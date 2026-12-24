import { HttpsError } from "firebase-functions/v2/https";
import type { Transaction } from "firebase-admin/firestore";
import {
  addToShort,
  ceilPenny,
  planCover,
  quoteCloseShort,
  quoteOpenShort,
  shortExposure,
  shortableCapital,
  type Holding,
  type Player,
  type Post,
  type Short,
  type Stock,
  type Trade,
} from "@fsm/shared";
import { gameCall, gameCtx, db, optString, readConfig, readParty, readState, reqNumber, reqString, tradingFee, type Refs } from "./common";
import { announceTrade, tradeTick } from "./marketEvents";
import { applyPool, bankFee, partyTags, updateTrader, type TradeCtx } from "./trading";

function shortSummary(s: Pick<Short, "ownerName" | "shares" | "stockName">, action: "opened" | "closed"): string {
  return `${s.ownerName} ${action} a short on ${s.shares.toFixed(2)} shares of ${s.stockName}`;
}

/** A player's open shorts, at a cost of one query. */
export async function readOpenShorts(tx: Transaction, R: Refs, uid: string): Promise<Short[]> {
  const snap = await tx.get(R.col("shorts").where("ownerId", "==", uid).where("status", "==", "open"));
  return snap.docs.map((d) => d.data() as Short);
}

/**
 * What the short limit is measured against: the player's capital (cash +
 * holdings value) and the value of the shorts they already have open, at
 * today's prices. Reads their holdings and only the stocks involved, so a
 * short doesn't hold up trades in everything else.
 */
export async function readShortBook(tx: Transaction, R: Refs, player: Player, openShorts: Short[], stock: Stock): Promise<{ capital: number; exposure: number }> {
  const holdings = (await tx.get(R.col("holdings").where("uid", "==", player.uid))).docs.map((d) => d.data() as Holding);
  const ids = [...new Set([...holdings.map((h) => h.stockId), ...openShorts.map((s) => s.stockId)])].filter((id) => id !== stock.id);
  const snaps = ids.length ? await tx.getAll(...ids.map((id) => R.stock(id))) : [];
  const prices = new Map<string, number>([[stock.id, stock.price]]);
  for (const s of snaps) if (s.exists) prices.set(s.id, (s.data() as Stock).price);
  const priceOf = (id: string) => prices.get(id) ?? 0;
  return {
    capital: shortableCapital(player.cash, holdings.reduce((sum, h) => sum + h.shares * priceOf(h.stockId), 0)),
    exposure: openShorts.reduce((sum, s) => sum + shortExposure(s.shares, priceOf(s.stockId)), 0),
  };
}

/** Open a short of `shares` (limit already checked), or add them to `existing`. */
export function settleOpenShort(c: TradeCtx, shares: number, existing: Short | null = null): { short: Short; trade: Trade } {
  const { tx, R, cfg, state, player, stock, now, postText } = c;
  const q = quoteOpenShort(stock, shares, tradingFee(cfg, c.party));
  const tick = tradeTick(stock, q.priceAfter, state.currentWeek, c.party);
  applyPool(tx, R, stock, q.newPoolCash, q.newPoolShares, q.priceAfter, tick.patch, { by: player.uid, at: now, week: state.currentWeek });
  updateTrader(c, player.cash + q.proceeds);
  bankFee(c, q.fee);

  let short: Short;
  if (existing) {
    const added = addToShort(existing, shares, q.priceAfter, q.proceeds);
    short = { ...existing, ...added };
    tx.update(R.short(existing.id), added);
  } else {
    const shortRef = R.col("shorts").doc();
    short = {
      id: shortRef.id,
      ownerId: player.uid,
      ownerName: player.displayName,
      stockId: stock.id,
      stockName: stock.displayName,
      shares,
      status: "open",
      openPrice: q.priceAfter,
      openProceeds: q.proceeds,
      openedAt: now,
      openWeek: state.currentWeek,
      borrowFeesPaid: 0,
    };
    tx.set(R.short(short.id), short);
  }
  const trade = recordTrade(c, { side: "sell", shares, cashAmount: q.proceeds, netCash: q.proceeds, fee: q.fee, priceBefore: q.priceBefore, priceAfter: q.priceAfter, kind: "openShort" });
  // A short's size for Discord is the value sold at the pre-trade price.
  announceTrade(tx, R, { kind: "openShort", traderName: player.displayName, stock, cash: shares * q.priceBefore, shares, priceBefore: q.priceBefore, priceAfter: q.priceAfter, postText, tick, party: c.party }, state, cfg, now);
  return { short, trade };
}

/**
 * Quick Trade's buy-back: `shares` across the player's shorts on this stock,
 * oldest first (party mode only, so there's no fee). A short that's only partly
 * covered stays open for the rest, and the covered part is filed as its own
 * closed short so profit and loss still add up.
 */
export function settleCover(c: TradeCtx, shorts: Short[], shares: number): Trade {
  const { tx, R, cfg, state, player, stock, now, postText } = c;
  const plan = planCover(shorts, shares, stock);
  const priceBefore = stock.poolCash / stock.poolShares;
  const priceAfter = plan.newPool.poolCash / plan.newPool.poolShares;
  const covered = plan.slices.reduce((a, s) => a + s.shares, 0);
  const tick = tradeTick(stock, priceAfter, state.currentWeek, c.party);
  applyPool(tx, R, stock, plan.newPool.poolCash, plan.newPool.poolShares, priceAfter, tick.patch, { by: player.uid, at: now, week: state.currentWeek });
  updateTrader(c, player.cash - plan.cost);
  for (const slice of plan.slices) {
    const closed = { status: "closed" as const, closePrice: slice.priceAfter, closeCost: slice.cost, realisedPnl: slice.realisedPnl, closedAt: now, closeWeek: state.currentWeek };
    if (!slice.remaining) {
      tx.update(R.short(slice.shortId), closed);
      continue;
    }
    const whole = shorts.find((s) => s.id === slice.shortId)!;
    tx.update(R.short(slice.shortId), slice.remaining);
    const partRef = R.col("shorts").doc();
    const part: Short = { ...whole, id: partRef.id, shares: slice.shares, openProceeds: slice.openProceeds, borrowFeesPaid: slice.borrowFeesPaid, ...closed };
    tx.set(R.short(part.id), part);
  }
  const trade = recordTrade(c, { side: "buy", shares: covered, cashAmount: plan.cost, netCash: -plan.cost, fee: 0, priceBefore, priceAfter, kind: "closeShort" });
  announceTrade(tx, R, { kind: "closeShort", traderName: player.displayName, stock, cash: plan.cost, shares: covered, priceBefore, priceAfter, postText, tick, party: c.party }, state, cfg, now);
  return trade;
}

/**
 * Open a synthetic short: sell `shares` you don't own into the pool, receive
 * cash now, and owe a buy-back later. Capped so total open-short value stays
 * within maxShortExposurePct of your capital (cash + holdings value).
 */
export const openShort = gameCall(async (req) => {
  const { uid, R, data } = await gameCtx(req);
  const stockId = reqString(data, "stockId", 128);
  const shares = reqNumber(data, "shares");
  const postText = optString(data, "postText", 5000);
  if (!(shares > 0)) throw new HttpsError("invalid-argument", "Shares must be positive.");
  if (stockId === uid) throw new HttpsError("permission-denied", "You can't short your own stock.");
  const now = Date.now();

  return db.runTransaction(async (tx) => {
    const cfg = await readConfig(tx, R);
    const { state, exists: stateExists } = await readState(tx, R, now);
    const party = await readParty(tx, R, now);
    const [playerSnap, stockSnap] = await Promise.all([tx.get(R.player(uid)), tx.get(R.stock(stockId))]);
    if (!playerSnap.exists) throw new HttpsError("permission-denied", "You're not an approved player.");
    const player = playerSnap.data() as Player;
    if (!player.isActive) throw new HttpsError("permission-denied", "Your account is deactivated.");
    if (!stockSnap.exists) throw new HttpsError("not-found", "Stock not found.");
    const stock = stockSnap.data() as Stock;
    if (!stock.listed) throw new HttpsError("failed-precondition", "That stock is delisted.");
    if (stock.ownerId === uid) throw new HttpsError("permission-denied", "You can't short your own stock.");
    if (postText && postText.length > cfg.maxPostLength) throw new HttpsError("invalid-argument", `Post must be at most ${cfg.maxPostLength} characters.`);

    // Exposure cap: existing open shorts + this one must stay within the fraction of capital.
    const { capital, exposure } = await readShortBook(tx, R, player, await readOpenShorts(tx, R, uid), stock);
    const q = quoteOpenShort(stock, shares, tradingFee(cfg, party));
    if (exposure + shortExposure(shares, q.priceAfter) > capital * cfg.maxShortExposurePct + 1e-6) {
      throw new HttpsError("failed-precondition", `That would exceed your short limit (${(cfg.maxShortExposurePct * 100).toFixed(0)}% of your £${capital.toFixed(2)} capital).`);
    }
    return settleOpenShort({ tx, R, cfg, state, stateExists, party, player, stock, now, postText }, shares).short;
  });
});

/**
 * Close an open short: buy the shares back from the pool. Players may close at
 * any time, in profit or at a loss, as long as they have the cash: if not, it
 * fails with `failed-precondition` and `details.shortfall` (the UI offers to
 * sell holdings first). Nothing is settled automatically here any more.
 */
export const closeShort = gameCall(async (req) => {
  const { uid, R, data } = await gameCtx(req);
  const shortId = reqString(data, "shortId", 128);
  const postText = optString(data, "postText", 5000);
  const now = Date.now();

  return db.runTransaction(async (tx) => {
    const cfg = await readConfig(tx, R);
    const { state, exists: stateExists } = await readState(tx, R, now);
    const party = await readParty(tx, R, now);
    const shortSnap = await tx.get(R.short(shortId));
    if (!shortSnap.exists) throw new HttpsError("not-found", "Short not found.");
    const short = shortSnap.data() as Short;
    if (short.ownerId !== uid) throw new HttpsError("permission-denied", "That isn't your short.");
    if (short.status !== "open") throw new HttpsError("failed-precondition", "That short is already closed.");

    const [playerSnap, stockSnap] = await Promise.all([tx.get(R.player(uid)), tx.get(R.stock(short.stockId))]);
    if (!playerSnap.exists) throw new HttpsError("permission-denied", "You're not an approved player.");
    const player = playerSnap.data() as Player;
    if (!stockSnap.exists) throw new HttpsError("not-found", "Stock not found.");
    const stock = stockSnap.data() as Stock;
    if (postText && postText.length > cfg.maxPostLength) throw new HttpsError("invalid-argument", `Post must be at most ${cfg.maxPostLength} characters.`);

    let q: ReturnType<typeof quoteCloseShort>;
    try {
      q = quoteCloseShort(stock, short.shares, tradingFee(cfg, party));
    } catch {
      throw new HttpsError("failed-precondition", "The pool is too shallow to buy these shares back right now.", { reason: "uncoverable" });
    }
    // Unaffordable: refuse, with the shortfall, so the player can sell holdings first.
    // (A margin call, and forced liquidation after its deadline, handle it if they don't.)
    if (q.cost > player.cash + 1e-6) {
      const shortfall = ceilPenny(q.cost - player.cash);
      throw new HttpsError("failed-precondition", `You need £${shortfall.toFixed(2)} more cash to buy this short back. Sell some holdings first.`, {
        reason: "insufficientCash",
        shortfall,
        cost: q.cost,
        cash: player.cash,
      });
    }
    const realisedPnl = short.openProceeds - q.cost - short.borrowFeesPaid;
    const c: TradeCtx = { tx, R, cfg, state, stateExists, party, player, stock, now, postText };

    const tick = tradeTick(stock, q.priceAfter, state.currentWeek, party);
    applyPool(tx, R, stock, q.newPoolCash, q.newPoolShares, q.priceAfter, tick.patch, { by: uid, at: now, week: state.currentWeek });
    bankFee(c, q.fee);
    tx.update(R.short(shortId), {
      status: "closed",
      closePrice: q.priceAfter,
      closeCost: q.cost,
      realisedPnl,
      closedAt: now,
      closeWeek: state.currentWeek,
    });
    recordTrade(c, { side: "buy", shares: short.shares, cashAmount: q.cost, netCash: -q.cost, fee: q.fee, priceBefore: q.priceBefore, priceAfter: q.priceAfter, kind: "closeShort" });
    announceTrade(tx, R, { kind: "closeShort", traderName: player.displayName, stock, cash: q.cost, shares: short.shares, priceBefore: q.priceBefore, priceAfter: q.priceAfter, postText, tick, party }, state, cfg, now);
    updateTrader(c, player.cash - q.cost);
    return { ...short, status: "closed", closePrice: q.priceAfter, closeCost: q.cost, realisedPnl, closedAt: now };
  });
});

/** Record a short open/close in the trades feed, with an optional linked post. */
function recordTrade(
  c: TradeCtx,
  a: Pick<Trade, "side" | "shares" | "cashAmount" | "netCash" | "fee" | "priceBefore" | "priceAfter"> & { kind: "openShort" | "closeShort" },
): Trade {
  const { tx, R, player, stock, state, now, postText } = c;
  const tradeRef = R.col("trades").doc();
  let linkedPostId: string | null = null;
  const summary = shortSummary({ ownerName: player.displayName, shares: a.shares, stockName: stock.displayName }, a.kind === "openShort" ? "opened" : "closed");
  if (postText) {
    const postRef = R.col("posts").doc();
    linkedPostId = postRef.id;
    const post: Post = {
      id: postRef.id,
      authorId: player.uid,
      authorName: player.displayName,
      taggedStockId: stock.id,
      taggedName: stock.displayName,
      text: postText,
      linkedTradeId: tradeRef.id,
      linkedTradeSummary: summary,
      reactions: {},
      reactionCount: 0,
      system: false,
      week: state.currentWeek,
      createdAt: now,
    };
    tx.set(postRef, post);
  }
  const doc: Trade = {
    id: tradeRef.id,
    traderId: player.uid,
    traderName: player.displayName,
    stockId: stock.id,
    stockName: stock.displayName,
    ...a,
    week: state.currentWeek,
    createdAt: now,
    linkedPostId,
    ...partyTags(c),
  };
  tx.set(tradeRef, doc);
  return doc;
}
