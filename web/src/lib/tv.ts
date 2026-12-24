/** Pure maths behind the TV page (app/bigscreen), kept apart so it can be unit-tested. */
import type { Trade } from "@fsm/shared";
import type { ChartPoint } from "./chart";

/**
 * Line colours on the TV's dark background, checked for colour-blind safety in
 * this order. There are eight; a ninth line onwards reuses them dashed (never a
 * new hue), and every line is also named at its end.
 */
export const TV_COLORS = ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263"] as const;

export function slotStyle(slot: number): { color: string; dashed: boolean } {
  return { color: TV_COLORS[slot % TV_COLORS.length], dashed: slot >= TV_COLORS.length };
}

/** Give each stock a colour slot it keeps for as long as it's shown: hiding one never recolours the rest. */
export function assignSlots(previous: ReadonlyMap<string, number>, ids: readonly string[]): Map<string, number> {
  const next = new Map<string, number>();
  for (const id of ids) if (previous.has(id)) next.set(id, previous.get(id)!);
  const used = new Set(next.values());
  for (const id of ids) {
    if (next.has(id)) continue;
    let slot = 0;
    while (used.has(slot)) slot++;
    used.add(slot);
    next.set(id, slot);
  }
  return next;
}

type PricePoint = Pick<Trade, "stockId" | "createdAt" | "priceBefore" | "priceAfter">;

/**
 * One stock's step line from `from` onwards. `trades` are oldest first. It
 * starts at the price before the first trade in view, or the current price if
 * there wasn't one. Hold the last point to draw up to now.
 */
export function priceLine(trades: readonly PricePoint[], stockId: string, from: number, price: number): ChartPoint[] {
  const mine = trades.filter((t) => t.stockId === stockId);
  const inView = mine.filter((t) => t.createdAt > from);
  const before = mine.length > inView.length ? mine[mine.length - inView.length - 1] : undefined;
  const start = before?.priceAfter ?? inView[0]?.priceBefore ?? price;
  return [{ t: from, v: start }, ...inView.map((t) => ({ t: t.createdAt, v: t.priceAfter }))];
}

/** The left edge of the graph: the rolling window, or the party's start while it's younger than that. */
export function windowStart(now: number, startedAt: number, windowMs: number): number {
  return Math.max(now - windowMs, Math.min(startedAt, now - 30_000));
}

/** Axis range: the lines in view plus 10% each side. Never so tight that pennies look like a crash. */
export function yRange(values: readonly number[]): { lo: number; hi: number } {
  if (!values.length) return { lo: 0, hi: 1 };
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = Math.max(max - min, ((max + min) / 2) * 0.02, 0.01);
  const mid = (max + min) / 2;
  return { lo: Math.max(0, mid - span * 0.6), hi: mid + span * 0.6 };
}

/** Nudge label centres apart so none overlap, staying in [top, bottom] and in order. Returns them in the input's order. */
export function spreadLabels(wanted: readonly number[], gap: number, top: number, bottom: number): number[] {
  const order = wanted.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y || a.i - b.i);
  const room = order.length > 1 ? Math.min(gap, (bottom - top) / (order.length - 1)) : gap;
  const ys: number[] = [];
  order.forEach((o, k) => ys.push(Math.max(o.y, top, k ? ys[k - 1] + room : top)));
  for (let k = ys.length - 1; k >= 0; k--) ys[k] = Math.min(ys[k], bottom - (ys.length - 1 - k) * room);
  const out: number[] = new Array(wanted.length);
  order.forEach((o, k) => (out[o.i] = ys[k]));
  return out;
}

const TICK_STEPS = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800].map((s) => s * 1000);

/** Clock-aligned times to mark along the bottom: as many as fit, up to `most`. */
export function timeTicks(from: number, to: number, most = 6): { at: number; label: string }[] {
  const step = TICK_STEPS.find((s) => (to - from) / s <= most) ?? TICK_STEPS.at(-1)!;
  const out = [];
  for (let at = Math.ceil(from / step) * step; at <= to; at += step) {
    out.push({ at, label: new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", ...(step < 60_000 ? { second: "2-digit" } : {}) }) });
  }
  return out;
}

/** How far a stock must move within a minute to be called out. */
export const BIG_MOVE = 0.05;
export const BIG_MOVE_MS = 60_000;

/** A stock's change over the last minute, if it's big enough to shout about. */
export function bigMove(trades: readonly PricePoint[], stockId: string, now: number, price: number): number | null {
  const then = priceLine(trades, stockId, now - BIG_MOVE_MS, price)[0].v;
  const change = then > 0 ? price / then - 1 : 0;
  return Math.abs(change) >= BIG_MOVE ? change : null;
}

/** Which way a post's trade went, from its summary line ("Sam bought 0.4 shares of Elliot (£20.00)"). */
export function summaryDirection(summary: string | null, author: string): "up" | "down" | null {
  if (!summary?.startsWith(author)) return null;
  const verb = summary.slice(author.length).trimStart();
  return /^(bought|closed a short)/.test(verb) ? "up" : /^(sold|opened a short)/.test(verb) ? "down" : null;
}
