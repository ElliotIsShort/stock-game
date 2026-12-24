import { describe, expect, it } from "vitest";
import type { BigScreenSession, Trade } from "@fsm/shared";
import { groupQuickTrades, mergeParts, nextPart, partySpans, tradeParts, type PartySpan } from "@/lib/partyFeed";

const MIN = 60_000;
const t = (id: string, createdAt: number, over: Partial<Trade> = {}): Trade => ({
  id, traderId: "sam", traderName: "Sam", stockId: "e", stockName: "Elliot", side: "buy", cashAmount: 10, netCash: -10, shares: 1, fee: 0,
  priceBefore: 50, priceAfter: 51, week: 1, createdAt, linkedPostId: null, ...over,
});
const span: PartySpan = { sessionId: "P1", startedAt: 100 * MIN, endedAt: 200 * MIN };
const quick = (id: string, at: number, over: Partial<Trade> = {}) => t(id, at, { bigScreenSessionId: "P1", quick: true, ...over });
const ids = (list: Trade[]) => list.map((x) => x.id);

/** Runs the parts against a full trade list the way the hook does, counting documents read. */
function load(all: Trade[], spans: PartySpan[], limit: number) {
  const parts = tradeParts(spans);
  const loaded: (Trade[] | undefined)[] = parts.map(() => undefined);
  let reads = 0;
  for (let i = nextPart(parts, loaded, limit); i !== null; i = nextPart(parts, loaded, limit)) {
    const p = parts[i];
    const rows = [...all].sort((a, b) => b.createdAt - a.createdAt);
    loaded[i] =
      p.kind === "party"
        ? rows.filter((x) => x.bigScreenSessionId === p.span.sessionId && x.quick === false)
        : rows.filter((x) => (p.after === null || x.createdAt > p.after) && (p.upTo === null || x.createdAt <= p.upTo)).slice(0, limit);
    reads += loaded[i]!.length;
  }
  return { ...mergeParts(parts, loaded, limit), reads };
}

describe("the feed steps around quick trades", () => {
  const before = Array.from({ length: 10 }, (_, i) => t(`b${i}`, (80 + i) * MIN));
  const after = [t("a0", 210 * MIN), t("a1", 220 * MIN)];
  const party = Array.from({ length: 500 }, (_, i) => quick(`q${i}`, 100 * MIN + 6_000 + i * 11_900));
  const normal = t("n", 150 * MIN, { bigScreenSessionId: "P1", quick: false });
  const all = [...before, ...party, normal, ...after];

  it("with no parties it's one plain query", () => {
    expect(tradeParts([])).toEqual([{ kind: "gap", after: null, upTo: null }]);
    const r = load(before, [], 5);
    expect(ids(r.trades)).toEqual(["b9", "b8", "b7", "b6", "b5"]);
    expect(r.completeTo).toBe(85 * MIN);
    expect(load(before, [], 50).completeTo).toBe(-Infinity);
  });

  it("skips 500 quick trades without reading them, and keeps normal ones made at the party", () => {
    const r = load(all, [span], 8);
    expect(ids(r.trades)).toEqual(["a1", "a0", "n", "b9", "b8", "b7", "b6", "b5", "b4", "b3", "b2"]);
    expect(r.reads).toBeLessThan(20);
    expect(r.completeTo).toBe(82 * MIN);
  });

  it("stops at the first part that has enough, and says how far back is complete", () => {
    const r = load(all, [span], 2);
    expect(ids(r.trades)).toEqual(["a1", "a0"]);
    expect(r.completeTo).toBe(210 * MIN);
  });

  it("works while the party is on, and past several parties", () => {
    const live = load([...before, ...party, normal], [{ ...span, endedAt: null }], 50);
    expect(ids(live.trades)).toEqual(["n", ...ids([...before].reverse())]);
    expect(live.completeTo).toBe(-Infinity);
    const older: PartySpan = { sessionId: "P0", startedAt: 10 * MIN, endedAt: 20 * MIN };
    const two = load([...all, t("old", 5 * MIN), t("q-old", 15 * MIN, { bigScreenSessionId: "P0", quick: true })], [span, older], 50);
    expect(two.completeTo).toBe(-Infinity);
    expect(two.trades).toHaveLength(14);
    expect(ids(two.trades).at(-1)).toBe("old");
  });

  it("doesn't lose or repeat a normal trade right on a party's edge", () => {
    const edge = [t("s", span.startedAt + 500), t("x", span.endedAt! - 500), t("y", span.endedAt! - 400, { bigScreenSessionId: "P1", quick: false })];
    expect(ids(load(edge, [span], 50).trades)).toEqual(["y", "x", "s"]);
  });

  it("knows every party the session doc remembers", () => {
    const s = { sessionId: "P2", active: true, startedAt: 5, endsAt: 99, past: [{ sessionId: "P1", startedAt: 1, endedAt: 2 }] } as unknown as BigScreenSession;
    expect(partySpans(s)).toEqual([{ sessionId: "P2", startedAt: 5, endedAt: null }, { sessionId: "P1", startedAt: 1, endedAt: 2 }]);
    expect(partySpans({ ...s, active: false, endedAt: 50, past: undefined })[0].endedAt).toBe(50);
    expect(partySpans(null)).toEqual([]);
  });
});

describe("groupQuickTrades", () => {
  it("makes one block per stock with a line per person and mood", () => {
    const g = groupQuickTrades([
      quick("4", 4, { side: "sell", priceBefore: 53, priceAfter: 52, cashAmount: 20 }),
      quick("3", 3, { traderId: "al", traderName: "Al", priceBefore: 52, priceAfter: 53 }),
      quick("2", 2, { stockId: "f", stockName: "Finn", priceBefore: 70, priceAfter: 69, side: "sell" }),
      quick("1", 1, { priceBefore: 50, priceAfter: 51 }),
      quick("0", 0, { priceBefore: 49, priceAfter: 50 }),
    ]);
    expect(g.map((x) => [x.stockName, x.count, x.from, x.to])).toEqual([["Elliot", 4, 49, 52], ["Finn", 1, 70, 69]]);
    expect(g[0].lines.map((l) => [l.traderName, l.direction, l.count, l.cash])).toEqual([["Sam", "up", 2, 20], ["Al", "up", 1, 10], ["Sam", "down", 1, 20]]);
  });
});
