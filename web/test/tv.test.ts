import { describe, expect, it } from "vitest";
import { TV_COLORS, assignSlots, bigMove, priceLine, slotStyle, spreadLabels, summaryDirection, timeTicks, windowStart, yRange } from "@/lib/tv";

const tr = (stockId: string, createdAt: number, priceBefore: number, priceAfter: number) => ({ stockId, createdAt, priceBefore, priceAfter });

describe("colours", () => {
  it("a stock keeps its colour when others are hidden or added", () => {
    const a = assignSlots(new Map(), ["x", "y", "z"]);
    expect([...a]).toEqual([["x", 0], ["y", 1], ["z", 2]]);
    const b = assignSlots(a, ["z", "w", "x"]);
    expect(b.get("z")).toBe(2);
    expect(b.get("x")).toBe(0);
    expect(b.get("w")).toBe(1); // y's, now free
  });
  it("a ninth line reuses the first colour, dashed", () => {
    expect(slotStyle(0)).toEqual({ color: TV_COLORS[0], dashed: false });
    expect(slotStyle(8)).toEqual({ color: TV_COLORS[0], dashed: true });
  });
});

describe("priceLine", () => {
  const trades = [tr("a", 10, 50, 52), tr("b", 15, 9, 8), tr("a", 20, 52, 55), tr("a", 30, 55, 54)];
  it("starts from the last price before the window", () => {
    expect(priceLine(trades, "a", 15, 54)).toEqual([{ t: 15, v: 52 }, { t: 20, v: 55 }, { t: 30, v: 54 }]);
  });
  it("starts from the first trade's price before it, or the current price with no trades", () => {
    expect(priceLine(trades, "a", 5, 54)[0]).toEqual({ t: 5, v: 50 });
    expect(priceLine(trades, "c", 5, 70)).toEqual([{ t: 5, v: 70 }]);
  });
});

describe("axes", () => {
  it("grows from the party's start, then rolls", () => {
    expect(windowStart(1_000_000, 940_000, 300_000)).toBe(940_000);
    expect(windowStart(1_000_000, 100_000, 300_000)).toBe(700_000);
    expect(windowStart(1_000_000, 999_000, 300_000)).toBe(970_000); // never narrower than 30s
  });
  it("pads the range, and never zooms in on pennies", () => {
    const r = yRange([50, 60]);
    expect(r.lo).toBeCloseTo(49);
    expect(r.hi).toBeCloseTo(61);
    const flat = yRange([50, 50.01]);
    expect(flat.hi - flat.lo).toBeGreaterThan(1);
  });
  it("marks about five clock times", () => {
    for (const ms of [30_000, 60_000, 300_000, 900_000, 3_600_000]) {
      const n = timeTicks(1_798_100_000_123, 1_798_100_000_123 + ms).length;
      expect(n).toBeGreaterThanOrEqual(2);
      expect(n).toBeLessThanOrEqual(6);
      expect(timeTicks(1_798_100_000_123, 1_798_100_000_123 + ms, 3).length).toBeLessThanOrEqual(3);
    }
  });
  it("spreads labels apart, in order and in bounds", () => {
    const ys = spreadLabels([100, 101, 99, 300], 20, 0, 310);
    const sorted = [ys[2], ys[0], ys[1], ys[3]];
    for (let i = 1; i < sorted.length; i++) expect(sorted[i] - sorted[i - 1]).toBeGreaterThanOrEqual(20 - 1e-9);
    const low = spreadLabels([305, 306, 307], 20, 0, 310);
    expect(Math.max(...low)).toBe(310);
    expect(Math.min(...low)).toBe(270);
    // More labels than fit: squeezed evenly, still inside.
    const tight = spreadLabels(Array(12).fill(50), 20, 0, 110);
    expect(Math.min(...tight)).toBeGreaterThanOrEqual(-1e-9);
    expect(Math.max(...tight)).toBeLessThanOrEqual(110 + 1e-9);
  });
});

describe("callouts", () => {
  it("shouts about 5% in a minute, not slower drifts", () => {
    const trades = [tr("a", 0, 48, 50), tr("a", 100_000, 50, 53)];
    expect(bigMove(trades, "a", 110_000, 53)).toBeCloseTo(0.06);
    expect(bigMove(trades, "a", 170_000, 53)).toBeNull();
    expect(bigMove([tr("a", 100_000, 50, 51)], "a", 110_000, 51)).toBeNull();
  });
  it("reads the mood from a post's trade summary", () => {
    expect(summaryDirection("Sam bought 0.40 shares of Elliot (£20.00)", "Sam")).toBe("up");
    expect(summaryDirection("Sam opened a short on 0.40 shares of Elliot", "Sam")).toBe("down");
    expect(summaryDirection("Sam closed a short on 0.40 shares of Elliot", "Sam")).toBe("up");
    expect(summaryDirection("Sam sold 0.40 shares of He bought it (£20.00)", "Sam")).toBe("down");
    expect(summaryDirection(null, "Sam")).toBeNull();
  });
});
