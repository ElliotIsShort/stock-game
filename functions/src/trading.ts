import { HttpsError } from "firebase-functions/v2/https";
import type { Transaction } from "firebase-admin/firestore";
import {
  CASH_EPSILON,
  SHARE_EPSILON,
  holdingAfterBuy,
  holdingAfterSell,
  quoteBuy,
  quoteSell,
  type BigScreenSession,
  type GameConfig,
  type GameState,
  type Holding,
  type Player,
  type Post,
  type Stock,
  type StockTradeMark,
  type Trade,
  type TradeSide,
} from "@fsm/shared";
import { gameCall, db, gameCtx, optString, readConfig, readParty, readState, reqNumber, reqString, tradingFee, type Refs } from "./common";
import { announceTrade, tradeTick, withHoldingStats } from "./marketEvents";

export function tradeSummary(t: Pick<Trade, "traderName" | "side" | "shares" | "stockName" | "cashAmount">): string {
  const verb = t.side === "buy" ? "bought" : "sold";
  return `${t.traderName} ${verb} ${t.shares.toFixed(2)} shares of ${t.stockName} (£${t.cashAmount.toFixed(2)})`;
}

/**
 * Everything a player's trade has read before it starts writing. Shared by
 * `trade`, `openShort`, `closeShort` and `quickTrade`.
 */
export interface TradeCtx {
  tx: Transaction;
  R: Refs;
  cfg: GameConfig;
  state: GameState;
  stateExists: boolean;
  /** The Big Screen session if one is on: no fees, no Discord posts, and the trade is tagged with it. */
  party: BigScreenSession | null;
  player: Player;
  stock: Stock;
  now: number;
  postText: string | null;
  /** Made with Quick Trade: tagged, and starts the player's cooldown. */
  quick?: boolean;
}

/** Fields on the trade doc saying it was made at a party. */
export function partyTags(c: Pick<TradeCtx, "party" | "quick">): Pick<Trade, "bigScreenSessionId" | "quick"> {
  return { ...(c.party ? { bigScreenSessionId: c.party.sessionId } : {}), ...(c.quick ? { quick: true } : {}) };
}

/** The trader's wallet and activity. One write per trade. */
export function updateTrader(c: TradeCtx, cash: number): void {
  c.tx.update(c.R.player(c.player.uid), { cash, lastActiveAt: c.now, isIdle: false, ...(c.quick ? { lastQuickTradeAt: c.now } : {}) });
}

/**
 * Fee → prize pool. Nothing to write when there's no fee, which also keeps
 * party trades from queueing up behind each other on the one state doc.
 */
export function bankFee(c: Pick<TradeCtx, "tx" | "R" | "state" | "stateExists">, fee: number): void {
  if (c.stateExists && fee === 0) return;
  const next = { prizePool: c.state.prizePool + fee, weekFees: c.state.weekFees + fee };
  if (c.stateExists) c.tx.update(c.R.state(), next);
  else c.tx.set(c.R.state(), { ...c.state, ...next });
}

/**
 * Buy with `amount` £ (fee included) or sell `amount` shares, already checked
 * against the player's cash or holding. Writes everything a trade changes.
 */
export function settleSpot(c: TradeCtx, side: TradeSide, amount: number, holding: Holding | null): Trade {
  const { tx, R, cfg, state, player, stock, now, postText } = c;
  const uid = player.uid;
  const stockId = stock.id;
  const fee = tradingFee(cfg, c.party);
  let newCash: number;
  let nextHolding: { shares: number; costBasis: number; holdingSince: number };
  let pool: { cash: number; shares: number };
  let result: Pick<Trade, "cashAmount" | "netCash" | "shares" | "fee" | "priceBefore" | "priceAfter">;

  if (side === "buy") {
    const q = quoteBuy(stock, amount, fee);
    newCash = player.cash - amount;
    nextHolding = holdingAfterBuy(holding, q.shares, amount, now);
    pool = { cash: q.newPoolCash, shares: q.newPoolShares };
    result = { cashAmount: amount, netCash: -amount, shares: q.shares, fee: q.fee, priceBefore: q.priceBefore, priceAfter: q.priceAfter };
  } else {
    const q = quoteSell(stock, amount, fee);
    newCash = player.cash + q.netCash;
    nextHolding = holdingAfterSell(holding!, amount, now);
    pool = { cash: q.newPoolCash, shares: q.newPoolShares };
    result = { cashAmount: q.grossCash, netCash: q.netCash, shares: amount, fee: q.fee, priceBefore: q.priceBefore, priceAfter: q.priceAfter };
  }
  const tradeData: Omit<Trade, "id" | "linkedPostId"> = {
    traderId: uid,
    traderName: player.displayName,
    stockId,
    stockName: stock.displayName,
    side,
    ...result,
    week: state.currentWeek,
    createdAt: now,
    ...partyTags(c),
  };

  const tick = tradeTick(stock, tradeData.priceAfter, state.currentWeek, c.party);
  applyPool(tx, R, stock, pool.cash, pool.shares, tradeData.priceAfter, tick.patch, { by: uid, at: now, week: state.currentWeek });

  // Wallet + holding.
  updateTrader(c, newCash);
  if (nextHolding.shares <= SHARE_EPSILON) tx.delete(R.holding(uid, stockId));
  else tx.set(R.holding(uid, stockId), { uid, stockId, ...nextHolding, updatedAt: now });

  bankFee(c, tradeData.fee);

  const tradeRef = R.col("trades").doc();
  let linkedPostId: string | null = null;
  if (postText) {
    const postRef = R.col("posts").doc();
    linkedPostId = postRef.id;
    const post: Post = {
      id: postRef.id,
      authorId: uid,
      authorName: player.displayName,
      taggedStockId: stockId,
      taggedName: stock.displayName,
      text: postText,
      linkedTradeId: tradeRef.id,
      linkedTradeSummary: tradeSummary(tradeData),
      reactions: {},
      reactionCount: 0,
      system: false,
      week: state.currentWeek,
      createdAt: now,
    };
    tx.set(postRef, post);
  }
  const tradeDoc: Trade = { id: tradeRef.id, ...tradeData, linkedPostId };
  tx.set(tradeRef, tradeDoc);

  announceTrade(tx, R, {
    kind: side,
    traderName: player.displayName,
    stock,
    cash: tradeData.cashAmount,
    shares: tradeData.shares,
    priceBefore: tradeData.priceBefore,
    priceAfter: tradeData.priceAfter,
    postText,
    tick,
    party: c.party,
  }, state, cfg, now);
  return tradeDoc;
}

/**
 * Execute a trade against a stock's pool. All AMM and fee math runs here;
 * the client only ever sends intent.
 *   buy:  amount = total cash to spend (fee included)
 *   sell: amount = shares to sell
 * Optional postText creates a post linked to this trade (§7).
 */
export const trade = gameCall(async (req) => {
  const { uid, R, data } = await gameCtx(req);
  const stockId = reqString(data, "stockId", 128);
  const side = data.side as TradeSide;
  if (side !== "buy" && side !== "sell") throw new HttpsError("invalid-argument", "side must be buy or sell.");
  const amount = reqNumber(data, "amount");
  if (!(amount > 0)) throw new HttpsError("invalid-argument", "Amount must be positive.");
  const postText = optString(data, "postText", 5000);
  if (stockId === uid) throw new HttpsError("permission-denied", "You can't trade your own stock.");
  const now = Date.now();

  return db.runTransaction(async (tx) => {
    const cfg = await readConfig(tx, R);
    const { state, exists: stateExists } = await readState(tx, R, now);
    const party = await readParty(tx, R, now);
    const [playerSnap, stockSnap, holdingSnap] = await Promise.all([
      tx.get(R.player(uid)),
      tx.get(R.stock(stockId)),
      tx.get(R.holding(uid, stockId)),
    ]);
    if (!playerSnap.exists) throw new HttpsError("permission-denied", "You're not an approved player.");
    const player = playerSnap.data() as Player;
    if (!player.isActive) throw new HttpsError("permission-denied", "Your account is delisted.");
    if (!stockSnap.exists) throw new HttpsError("not-found", "Stock not found.");
    const stock = stockSnap.data() as Stock;
    if (!stock.listed) throw new HttpsError("failed-precondition", "That stock is delisted.");
    if (stock.ownerId === uid) throw new HttpsError("permission-denied", "You can't trade your own stock.");
    if (postText && postText.length > cfg.maxPostLength) throw new HttpsError("invalid-argument", `Post must be at most ${cfg.maxPostLength} characters.`);
    // Holdings from before cost tracking get it rebuilt from their trades (a read, so before any writes).
    const holding = await withHoldingStats(tx, R, holdingSnap.exists ? (holdingSnap.data() as Holding) : null);
    const ctx: TradeCtx = { tx, R, cfg, state, stateExists, party, player, stock, now, postText };

    if (side === "buy") {
      if (amount < 0.01) throw new HttpsError("invalid-argument", "Minimum buy is £0.01.");
      if (amount > player.cash + CASH_EPSILON) throw new HttpsError("failed-precondition", "Not enough cash.");
      return settleSpot(ctx, "buy", Math.min(amount, player.cash), holding);
    }
    const heldShares = holding?.shares ?? 0;
    if (amount > heldShares + SHARE_EPSILON) throw new HttpsError("failed-precondition", "You don't hold that many shares.");
    // Selling "all" may differ from the stored balance by float dust; clamp.
    const sellShares = Math.min(amount, heldShares);
    if (!holding || !(sellShares > 0)) throw new HttpsError("failed-precondition", "You don't hold any shares.");
    return settleSpot(ctx, "sell", sellShares, holding);
  });
});

/** Apply a trade's pool change. `mark` identifies the trade for the onStockTraded trigger. */
export function applyPool(tx: Transaction, R: Refs, stock: Stock, poolCash: number, poolShares: number, price: number, extra: Partial<Stock>, mark: StockTradeMark) {
  tx.update(R.stock(stock.id), {
    lastTrade: mark,
    poolCash,
    poolShares,
    k: poolCash * poolShares,
    price,
    weekHigh: Math.max(stock.weekHigh, price),
    weekLow: Math.min(stock.weekLow, price),
    weekTradeCount: stock.weekTradeCount + 1,
    ...extra,
  });
}
