import type { BigScreenSession, Trade } from "@fsm/shared";

/**
 * A party can make hundreds of quick trades, so the feed shows them as one
 * item per party instead of loading and listing them all. It steps around them:
 * the newest-first trades are read in parts, alternating between the gaps
 * outside parties (by time) and the normal trades made during one (by tag).
 */
export interface PartySpan {
  sessionId: string;
  startedAt: number;
  /** Null while it's on. */
  endedAt: number | null;
}

/** Every party this game remembers, newest first. */
export function partySpans(last: BigScreenSession | null): PartySpan[] {
  if (!last) return [];
  return [{ sessionId: last.sessionId, startedAt: last.startedAt, endedAt: last.active ? null : (last.endedAt ?? last.endsAt) }, ...(last.past ?? [])];
}

export type TradePart = { kind: "gap"; after: number | null; upTo: number | null } | { kind: "party"; span: PartySpan };

/** A trade can be timed just inside a party but settle just outside it (or the reverse), so parts overlap by this much. */
const OVERLAP_MS = 5000;

/** The parts to read, newest first. With no parties that's one open-ended gap: the plain feed query. */
export function tradeParts(spans: readonly PartySpan[]): TradePart[] {
  const parts: TradePart[] = [];
  let upTo: number | null = null;
  for (const span of spans) {
    if (span.endedAt !== null) parts.push({ kind: "gap", after: span.endedAt - OVERLAP_MS, upTo });
    parts.push({ kind: "party", span });
    upTo = span.startedAt + OVERLAP_MS;
  }
  parts.push({ kind: "gap", after: null, upTo });
  return parts;
}

/** Whether a gap's query stopped at its limit, so older trades in it are missing. */
const cutShort = (part: TradePart, loaded: readonly Trade[], limit: number) => part.kind === "gap" && loaded.length >= limit;

/** What the parts loaded so far add up to. `completeTo` is how far back nothing is missing (−∞ for everything). */
export function mergeParts(parts: readonly TradePart[], loaded: readonly (readonly Trade[] | undefined)[], limit: number): { trades: Trade[]; completeTo: number } {
  const known = new Set(parts.flatMap((p) => (p.kind === "party" ? [p.span.sessionId] : [])));
  const byId = new Map<string, Trade>();
  let completeTo = -Infinity;
  parts.forEach((part, i) => {
    const list = loaded[i];
    for (const t of list ?? []) if (!(t.quick && t.bigScreenSessionId && known.has(t.bigScreenSessionId))) byId.set(t.id, t);
    if (completeTo !== -Infinity) return;
    if (!list) completeTo = (part.kind === "gap" ? part.upTo : part.span.endedAt) ?? Infinity;
    else if (cutShort(part, list, limit)) completeTo = list.at(-1)!.createdAt;
  });
  return { trades: [...byId.values()].sort((a, b) => b.createdAt - a.createdAt), completeTo };
}

/** The next part to open, or null while what's open is enough (or still loading). */
export function nextPart(parts: readonly TradePart[], loaded: readonly (readonly Trade[] | undefined)[], limit: number): number | null {
  let count = 0;
  for (let i = 0; i < parts.length; i++) {
    const list = loaded[i];
    if (!list) return i;
    count += list.length;
    if (count >= limit || cutShort(parts[i], list, limit)) return null;
  }
  return null;
}

export interface QuickLine {
  traderId: string;
  traderName: string;
  direction: "up" | "down";
  count: number;
  cash: number;
}

export interface QuickStockGroup {
  stockId: string;
  stockName: string;
  /** Price before the first and after the last quick trade shown. */
  from: number;
  to: number;
  count: number;
  /** "Sam 😡 ×6", busiest first. */
  lines: QuickLine[];
}

/** Quick trades (newest first) as one block per stock, busiest first. */
export function groupQuickTrades(trades: readonly Trade[]): QuickStockGroup[] {
  const groups = new Map<string, QuickStockGroup>();
  for (const t of trades) {
    const g = groups.get(t.stockId) ?? { stockId: t.stockId, stockName: t.stockName, from: t.priceBefore, to: t.priceAfter, count: 0, lines: [] };
    g.from = t.priceBefore; // ends up as the oldest trade's
    g.count++;
    const direction = t.side === "buy" ? "up" : "down";
    let line = g.lines.find((l) => l.traderId === t.traderId && l.direction === direction);
    if (!line) g.lines.push((line = { traderId: t.traderId, traderName: t.traderName, direction, count: 0, cash: 0 }));
    line.count++;
    line.cash += t.cashAmount;
    groups.set(t.stockId, g);
  }
  const out = [...groups.values()].sort((a, b) => b.count - a.count || a.stockName.localeCompare(b.stockName));
  for (const g of out) g.lines.sort((a, b) => b.count - a.count || a.traderName.localeCompare(b.traderName));
  return out;
}
