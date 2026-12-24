/**
 * Big Screen Mode ("party mode"): a session where every player's phone gets
 * two-button Quick Trade, trading fees are off, and a TV shows live prices.
 * Pure helpers shared by the functions (which run them) and the web app (which
 * uses the same code to label and grey out the buttons).
 *
 * Pools stay at their NORMAL depth throughout. Changing depth while the price
 * stays put would let people buy in a shallow pool and sell in a deep one for
 * free money, and could sink a stock further than normal trading can lift it.
 */
import type { Pool } from "./amm";
import { SHARE_EPSILON } from "./economy";
import { isServerCode } from "./servers";
import { quoteCloseShort } from "./shorts";
import type { Short, Stock, Trade } from "./types";

export type BigScreenEndReason = "admin" | "timeout" | "weeklyClose" | "archived";

/** Stored at `meta/bigScreen`. Members can read it; only functions write it. */
export interface BigScreenSession {
  active: boolean;
  /** New id per session: ties its trades, recap and sign-up code together. */
  sessionId: string;
  startedAt: number;
  /** Admin uid. */
  startedBy: string;
  /** Ends by itself at this time (the timeout, or the weekly close if that's sooner). */
  endsAt: number;
  endedAt?: number;
  endReason?: BigScreenEndReason;
  /** Stocks on the TV, in legend order. */
  shownStockIds: string[];
  /** The TV graph's rolling window. */
  windowMinutes: number;
  /** Gap between one player's quick trades. */
  cooldownSeconds: number;
  /** Every listed stock's price when the session started (or when it listed, if later). */
  startPrices: Record<string, number>;
  /** Written when the session ends. */
  recap?: BigScreenRecap;
  /** Earlier sessions, newest first: the feed collapses each one's quick trades into a single item. */
  past?: PastParty[];
}

export interface PastParty {
  sessionId: string;
  startedAt: number;
  endedAt: number;
}

/** `past` for a new session: the one before it, then what that one remembered. */
export function pastParties(previous: BigScreenSession | null | undefined): PastParty[] {
  if (!previous || previous.endedAt === undefined) return previous?.past ?? [];
  return [{ sessionId: previous.sessionId, startedAt: previous.startedAt, endedAt: previous.endedAt }, ...(previous.past ?? [])].slice(0, 100);
}

// ---------- Bounds ----------

export const QUICK_AMOUNT = { min: 1, max: 10_000 } as const;
export const BIG_SCREEN_BOUNDS = {
  cooldownSeconds: { min: 0, max: 30, default: 2 },
  windowMinutes: { min: 1, max: 60, default: 5 },
  timeoutHours: { min: 1, max: 12, default: 6 },
  shownStocks: { min: 1, max: 12 },
} as const;

export interface BigScreenSettings {
  shownStockIds: string[];
  windowMinutes: number;
  cooldownSeconds: number;
}

type Validated<T> = { ok: true; value: T } | { ok: false; error: string };

function inRange(v: unknown, b: { min: number; max: number }): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= b.min && v <= b.max;
}

export function validateTimeoutHours(v: unknown): Validated<number> {
  const b = BIG_SCREEN_BOUNDS.timeoutHours;
  if (v === undefined || v === null) return { ok: true, value: b.default };
  return inRange(v, b) ? { ok: true, value: v } : { ok: false, error: `The time limit must be ${b.min}–${b.max} hours.` };
}

/**
 * Check a patch of the settings an admin can set at the start or change live.
 * Only the keys present are checked and returned. `listedIds` is every listed
 * stock in this game.
 */
export function validateBigScreenPatch(patch: Record<string, unknown>, listedIds: readonly string[]): Validated<Partial<BigScreenSettings>> {
  const value: Partial<BigScreenSettings> = {};
  if (patch.cooldownSeconds !== undefined) {
    const b = BIG_SCREEN_BOUNDS.cooldownSeconds;
    if (!inRange(patch.cooldownSeconds, b)) return { ok: false, error: `The cooldown must be ${b.min}–${b.max} seconds.` };
    value.cooldownSeconds = patch.cooldownSeconds;
  }
  if (patch.windowMinutes !== undefined) {
    const b = BIG_SCREEN_BOUNDS.windowMinutes;
    if (!inRange(patch.windowMinutes, b)) return { ok: false, error: `The graph window must be ${b.min}–${b.max} minutes.` };
    value.windowMinutes = patch.windowMinutes;
  }
  if (patch.shownStockIds !== undefined) {
    const b = BIG_SCREEN_BOUNDS.shownStocks;
    const ids = patch.shownStockIds;
    if (!Array.isArray(ids) || !ids.every((i): i is string => typeof i === "string")) return { ok: false, error: "The stocks to show must be a list." };
    const unique = [...new Set(ids)];
    if (unique.length < b.min || unique.length > b.max) return { ok: false, error: `Show between ${b.min} and ${b.max} stocks.` };
    if (!unique.every((i) => listedIds.includes(i))) return { ok: false, error: "One of those stocks isn't listed." };
    value.shownStockIds = unique;
  }
  return { ok: true, value };
}

/** What the TV shows unless the admin picks: every listed stock, or the busiest dozen this week. */
export function defaultShownStocks(stocks: readonly Pick<Stock, "id" | "listed" | "weekTradeCount">[]): string[] {
  return stocks
    .filter((s) => s.listed)
    .sort((a, b) => b.weekTradeCount - a.weekTradeCount || a.id.localeCompare(b.id))
    .slice(0, BIG_SCREEN_BOUNDS.shownStocks.max)
    .map((s) => s.id);
}

/** The session if party mode is on right now. One past its time counts as off, even before the scheduler has tidied it up. */
export function liveSession(session: BigScreenSession | null | undefined, now: number): BigScreenSession | null {
  return session && session.active && now < session.endsAt ? session : null;
}

// ---------- Party codes ----------
// The TV's QR code links to `?party=<code>`, so a sign-up made at the party can be
// announced there. Without it, someone joining a different game mid-party would show
// up on this TV. Like an invite code it grants nothing: approval still decides.

const SESSION_ID_RE = /^[A-Za-z0-9]{10,40}$/;

export function partyCode(serverId: string, sessionId: string): string {
  return `${serverId}-${sessionId}`;
}

export function parsePartyCode(raw: unknown): { serverId: string; sessionId: string } | null {
  if (typeof raw !== "string") return null;
  const i = raw.indexOf("-");
  if (i < 0) return null;
  const serverId = raw.slice(0, i);
  const sessionId = raw.slice(i + 1);
  return isServerCode(serverId) && SESSION_ID_RE.test(sessionId) ? { serverId, sessionId } : null;
}

// ---------- Quick Trade ----------

/** Shares to sell so exactly `cash` leaves the pool (no fee). Infinity if the pool doesn't hold that much. */
export function sharesToSellFor(pool: Pool, cash: number): number {
  return cash < pool.poolCash ? (pool.poolShares * cash) / (pool.poolCash - cash) : Infinity;
}

/** Shares that `cash` buys (no fee). */
export function sharesBoughtFor(pool: Pool, cash: number): number {
  return (pool.poolShares * cash) / (pool.poolCash + cash);
}

export type QuickDirection = "up" | "down";

export type QuickRefusal = "noCash" | "shortLimit";

export type QuickPlan =
  | { kind: "buy"; cash: number }
  | { kind: "sell"; shares: number }
  | { kind: "openShort"; shares: number }
  | { kind: "closeShort"; shares: number }
  | { kind: "refused"; reason: QuickRefusal; message: string };

export interface QuickInput {
  direction: QuickDirection;
  /** The player's fixed £ amount. */
  amount: number;
  cash: number;
  pool: Pool;
  /** Shares of this stock the player holds. */
  heldShares: number;
  /** Shares of this stock the player is short, over all their open shorts on it. */
  shortShares: number;
  /** How much more short exposure (£) they may take on: see `shortRoom`. */
  shortRoom: number;
}

/** What `quickTrade` returns. */
export interface QuickTradeResult {
  tradeId: string;
  kind: Exclude<QuickPlan["kind"], "refused">;
  shares: number;
  /** £ that changed hands. */
  cash: number;
  priceAfter: number;
}

/** £ of extra short exposure allowed: the cap (a fraction of cash + holdings) less what's already open. */
export function shortRoom(capital: number, openExposure: number, maxShortExposurePct: number): number {
  return Math.max(0, capital * maxShortExposurePct - openExposure);
}

/**
 * What one tap does (trading fees are off, so none appear here).
 *   😀 up:   buy back an open short first, otherwise buy. Limited to the cash you have.
 *   😡 down: sell shares you hold (all of them if they're worth less than the amount),
 *            otherwise short, within the normal limit.
 */
export function planQuickTrade(i: QuickInput): QuickPlan {
  if (i.direction === "up") {
    const cash = Math.min(i.amount, i.cash);
    if (cash < QUICK_AMOUNT.min) return { kind: "refused", reason: "noCash", message: "You're out of cash. Sell something first." };
    if (i.shortShares > SHARE_EPSILON) {
      const shares = Math.min(i.shortShares, sharesBoughtFor(i.pool, cash));
      return { kind: "closeShort", shares: i.shortShares - shares <= SHARE_EPSILON ? i.shortShares : shares };
    }
    return { kind: "buy", cash };
  }
  const wanted = sharesToSellFor(i.pool, i.amount);
  if (i.heldShares > SHARE_EPSILON) return { kind: "sell", shares: i.heldShares - wanted <= SHARE_EPSILON ? i.heldShares : wanted };
  // Valued at the price after the sale, like a normal short's limit check.
  const exposure = Number.isFinite(wanted) ? (wanted * (i.pool.poolCash - i.amount)) / (i.pool.poolShares + wanted) : Infinity;
  if (exposure > i.shortRoom + 1e-6) {
    return { kind: "refused", reason: "shortLimit", message: "You've reached your short limit. Try a smaller amount, or tap 😀 to buy some back." };
  }
  return { kind: "openShort", shares: wanted };
}

// ---------- One short per stock ----------
// Every 😡 tap would otherwise leave its own short to close by hand.

/** Add shares to an open short: proceeds add up, and the open price becomes the average weighted by shares. */
export function addToShort(short: Pick<Short, "shares" | "openPrice" | "openProceeds">, shares: number, price: number, proceeds: number) {
  const total = short.shares + shares;
  return {
    shares: total,
    openPrice: (short.openPrice * short.shares + price * shares) / total,
    openProceeds: short.openProceeds + proceeds,
  };
}

export interface CoverSlice {
  shortId: string;
  shares: number;
  /** Cash this slice costs to buy back. */
  cost: number;
  priceAfter: number;
  /** Its share of what the short raised and has paid in borrow fees. */
  openProceeds: number;
  borrowFeesPaid: number;
  realisedPnl: number;
  /** What's left open, or null if this closes the short. */
  remaining: { shares: number; openProceeds: number; borrowFeesPaid: number } | null;
}

/** Buy back `shares` across a player's shorts on one stock, oldest first, splitting the last one if needed. */
export function planCover(shorts: readonly Short[], shares: number, pool: Pool): { slices: CoverSlice[]; cost: number; newPool: Pool } {
  let left = shares;
  let p: Pool = { poolCash: pool.poolCash, poolShares: pool.poolShares };
  const slices: CoverSlice[] = [];
  for (const s of [...shorts].sort((a, b) => a.openedAt - b.openedAt)) {
    if (left <= SHARE_EPSILON) break;
    const all = s.shares - left <= SHARE_EPSILON;
    const take = all ? s.shares : left;
    const part = all ? 1 : take / s.shares;
    const q = quoteCloseShort(p, take, 0);
    const openProceeds = s.openProceeds * part;
    const borrowFeesPaid = s.borrowFeesPaid * part;
    slices.push({
      shortId: s.id,
      shares: take,
      cost: q.cost,
      priceAfter: q.priceAfter,
      openProceeds,
      borrowFeesPaid,
      realisedPnl: openProceeds - q.cost - borrowFeesPaid,
      remaining: all ? null : { shares: s.shares - take, openProceeds: s.openProceeds - openProceeds, borrowFeesPaid: s.borrowFeesPaid - borrowFeesPaid },
    });
    p = { poolCash: q.newPoolCash, poolShares: q.newPoolShares };
    left -= take;
  }
  return { slices, cost: slices.reduce((a, s) => a + s.cost, 0), newPool: p };
}

// ---------- Recap ----------

export interface BigScreenStockRecap {
  stockId: string;
  name: string;
  startPrice: number;
  endPrice: number;
  /** endPrice ÷ startPrice − 1. */
  change: number;
  high: number;
  low: number;
  trades: number;
  volume: number;
}

export interface BigScreenRecap {
  /** The stocks on the TV at the end, biggest riser first. */
  stocks: BigScreenStockRecap[];
  /** Out of every stock, shown or not. Null when nothing rose / fell / traded. */
  topRiser: BigScreenStockRecap | null;
  topFaller: BigScreenStockRecap | null;
  mostTraded: BigScreenStockRecap | null;
  mostActive: { uid: string; name: string; trades: number } | null;
  totalTrades: number;
  /** Σ £ traded, buys and sells alike. */
  totalVolume: number;
}

/** The numbers for the end-of-party recap. `stocks` are the listed stocks at the end, with their final prices. */
export function recapBigScreen(
  trades: readonly Pick<Trade, "traderId" | "traderName" | "stockId" | "cashAmount" | "priceBefore" | "priceAfter">[],
  startPrices: Record<string, number>,
  stocks: readonly Pick<Stock, "id" | "displayName" | "price">[],
  shownStockIds: readonly string[],
): BigScreenRecap {
  const all = stocks.map((s): BigScreenStockRecap => {
    const mine = trades.filter((t) => t.stockId === s.id);
    const startPrice = startPrices[s.id] ?? s.price;
    const seen = [startPrice, s.price, ...mine.map((t) => t.priceAfter)];
    return {
      stockId: s.id,
      name: s.displayName,
      startPrice,
      endPrice: s.price,
      change: startPrice > 0 ? s.price / startPrice - 1 : 0,
      high: Math.max(...seen),
      low: Math.min(...seen),
      trades: mine.length,
      volume: mine.reduce((a, t) => a + t.cashAmount, 0),
    };
  });
  const byChange = [...all].sort((a, b) => b.change - a.change || a.name.localeCompare(b.name));
  const byTrades = [...all].sort((a, b) => b.trades - a.trades || b.volume - a.volume || a.name.localeCompare(b.name));
  const traders = new Map<string, { uid: string; name: string; trades: number }>();
  for (const t of trades) {
    const row = traders.get(t.traderId) ?? { uid: t.traderId, name: t.traderName, trades: 0 };
    row.trades++;
    traders.set(t.traderId, row);
  }
  const rose = byChange[0];
  const fell = byChange.at(-1);
  // Under 0.05% would be shown as 0.0%.
  const moved = 0.0005;
  return {
    stocks: byChange.filter((s) => shownStockIds.includes(s.stockId)),
    topRiser: rose && rose.change >= moved ? rose : null,
    topFaller: fell && fell.change <= -moved ? fell : null,
    mostTraded: byTrades[0]?.trades ? byTrades[0] : null,
    mostActive: [...traders.values()].sort((a, b) => b.trades - a.trades || a.name.localeCompare(b.name))[0] ?? null,
    totalTrades: trades.length,
    totalVolume: trades.reduce((a, t) => a + t.cashAmount, 0),
  };
}

const money = (n: number) => `£${n.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const signed = (n: number) => `${n >= 0 ? "+" : "−"}${Math.abs(n * 100).toFixed(1)}%`;

/** The recap as sentences, for the feed post (and Discord's description). */
export function bigScreenRecapText(r: BigScreenRecap): string {
  if (r.totalTrades === 0) return "The party's over. Nobody traded!";
  const parts = [`The party's over: ${r.totalTrades} trade${r.totalTrades === 1 ? "" : "s"} worth ${money(r.totalVolume)}.`];
  if (r.topRiser) parts.push(`Biggest riser: ${r.topRiser.name} ${signed(r.topRiser.change)} (${money(r.topRiser.startPrice)} → ${money(r.topRiser.endPrice)}).`);
  if (r.topFaller) parts.push(`Biggest faller: ${r.topFaller.name} ${signed(r.topFaller.change)} (${money(r.topFaller.startPrice)} → ${money(r.topFaller.endPrice)}).`);
  if (r.mostTraded) parts.push(`Most traded: ${r.mostTraded.name}.`);
  if (r.mostActive) parts.push(`Busiest trader: ${r.mostActive.name} with ${r.mostActive.trades}.`);
  return parts.join(" ");
}
