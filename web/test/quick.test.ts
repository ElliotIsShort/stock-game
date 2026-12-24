import { describe, expect, it } from "vitest";
import { planQuickTrade, type QuickInput } from "@fsm/shared";
import { parseQuickAmount, quickLabel, quickResultText, shortGbp } from "@/lib/quick";

const pool = { poolCash: 4000, poolShares: 80 }; // price £50
const label = (over: Partial<QuickInput>) => {
  const i: QuickInput = { direction: "up", amount: 25, cash: 1000, pool, heldShares: 0, shortShares: 0, shortRoom: 500, ...over };
  return quickLabel(planQuickTrade(i), pool, i.heldShares);
};

describe("Quick Trade button labels say exactly what the tap will do", () => {
  it("😀", () => {
    expect(label({})).toEqual({ verb: "Buy", amount: "£25" });
    expect(label({ cash: 12.3 })).toEqual({ verb: "Buy", amount: "£12.30" });
    expect(label({ shortShares: 4 })).toEqual({ verb: "Buy back", amount: "£25" });
    expect(label({ cash: 0.5 })).toEqual({ verb: "No cash", amount: null });
  });
  it("😡", () => {
    expect(label({ direction: "down", heldShares: 5 })).toEqual({ verb: "Sell", amount: "£25" });
    expect(label({ direction: "down", heldShares: 0.1 }).verb).toBe("Sell all");
    expect(label({ direction: "down", heldShares: 0.1 }).amount).toBe("£4.99");
    expect(label({ direction: "down" })).toEqual({ verb: "Short", amount: "£25" });
    expect(label({ direction: "down", shortRoom: 5 })).toEqual({ verb: "Short limit", amount: null });
  });
});

describe("amounts", () => {
  it("accepts £1 to £10,000, to the penny", () => {
    expect(parseQuickAmount("7.509")).toBe(7.51);
    expect(parseQuickAmount("10000")).toBe(10_000);
    for (const bad of [null, "", " ", "0.5", "10001", "abc", "-5"]) expect(parseQuickAmount(bad)).toBeNull();
  });
  it("shows pounds plainly and pence only when there are some", () => {
    expect(shortGbp(25)).toBe("£25");
    expect(shortGbp(24.9999999)).toBe("£25");
    expect(shortGbp(1500)).toBe("£1,500");
    expect(shortGbp(12.3)).toBe("£12.30");
    expect(quickResultText({ kind: "closeShort", cash: 9.5 })).toBe("Bought back £9.50");
  });
});
