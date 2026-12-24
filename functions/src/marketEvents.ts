import type { Transaction } from "firebase-admin/firestore";
import {
  bigTradeMessage,
  defaultTicker,
  positionFromTrades,
  priceTick,
  recordMessage,
  type BigScreenSession,
  type GameConfig,
  type GameState,
  type Holding,
  type Stock,
  type Trade,
  type TradeKind,
} from "@fsm/shared";
import type { Refs } from "./common";
import { enqueueDiscord, isBigTrade } from "./discord";

/** Stored ticker, or the default the market would assign (legacy stocks, until backfilled). */
export function tickerFor(stock: Pick<Stock, "ticker" | "displayName">): string {
  return stock.ticker ?? defaultTicker(stock.displayName, new Set());
}

/**
 * `priceTick` for a player's trade. During a party records still count but
 * aren't announced, so they aren't marked as announced this week either: the
 * next record after the party can still be news.
 */
export function tradeTick(stock: Stock, priceAfter: number, week: number, party: BigScreenSession | null): ReturnType<typeof priceTick> {
  const tick = priceTick(stock, priceAfter, week);
  if (!party) return tick;
  const { allTimeHigh, allTimeLow } = tick.patch;
  return { patch: { allTimeHigh, allTimeLow }, announceHigh: false, announceLow: false };
}

/**
 * Discord side effects of one price-moving trade: a "big trade" post, and
 * all-time high/low posts. Call with the result of `tradeTick`. Silent during a
 * party: the recap at the end covers it.
 */
export function announceTrade(
  tx: Transaction,
  R: Refs,
  a: {
    kind: TradeKind;
    traderName: string;
    stock: Stock;
    cash: number;
    shares: number;
    priceBefore: number;
    priceAfter: number;
    postText?: string | null;
    tick: ReturnType<typeof priceTick>;
    party: BigScreenSession | null;
  },
  state: GameState,
  cfg: GameConfig,
  now: number,
): void {
  if (a.party) return;
  const ticker = tickerFor(a.stock);
  if (isBigTrade(a.cash, state, cfg)) {
    enqueueDiscord(tx, R, "normal", "bigTrade", bigTradeMessage({
      kind: a.kind,
      traderName: a.traderName,
      ownerId: a.stock.ownerId,
      stockName: a.stock.displayName,
      ticker,
      cash: a.cash,
      shares: a.shares,
      priceBefore: a.priceBefore,
      priceAfter: a.priceAfter,
      postText: a.postText,
    }), now);
  }
  if (a.tick.announceHigh) enqueueDiscord(tx, R, "normal", "allTimeHigh", recordMessage(a.stock.ownerId, ticker, "high", a.priceAfter, a.stock.displayName), now);
  if (a.tick.announceLow) enqueueDiscord(tx, R, "normal", "allTimeLow", recordMessage(a.stock.ownerId, ticker, "low", a.priceAfter, a.stock.displayName), now);
}

/**
 * Cost basis and holding run for a holding from before those fields existed,
 * rebuilt from the player's trades in that stock. A read: call it before any
 * of the transaction's writes.
 */
export async function legacyHoldingStats(tx: Transaction, R: Refs, uid: string, stockId: string): Promise<{ costBasis: number; holdingSince: number }> {
  const snap = await tx.get(R.col("trades").where("traderId", "==", uid).where("stockId", "==", stockId));
  const pos = positionFromTrades(snap.docs.map((d) => d.data() as Trade), 0);
  return { costBasis: pos.costBasis, holdingSince: pos.holdingSince ?? 0 };
}

/** Fill in costBasis/holdingSince on a holding that lacks them (see legacyHoldingStats). */
export async function withHoldingStats(tx: Transaction, R: Refs, h: Holding | null): Promise<Holding | null> {
  if (!h || (h.costBasis != null && h.holdingSince != null)) return h;
  return { ...h, ...(await legacyHoldingStats(tx, R, h.uid, h.stockId)) };
}
