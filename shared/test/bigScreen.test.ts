import { describe, expect, it } from "vitest";
import { listingPool, quoteBuy, quoteSell } from "../src/amm";
import {
  addToShort,
  bigScreenRecapText,
  defaultShownStocks,
  liveSession,
  parsePartyCode,
  partyCode,
  planCover,
  planQuickTrade,
  recapBigScreen,
  sharesBoughtFor,
  sharesToSellFor,
  shortRoom,
  validateBigScreenPatch,
  validateTimeoutHours,
  type BigScreenSession,
  type QuickInput,
} from "../src/bigScreen";
import { DEFAULT_CONFIG } from "../src/config";
import { bigScreenRecapMessage, ipoRequestMessage, mentionUids } from "../src/discord";
import { quoteCloseShort, quoteOpenShort } from "../src/shorts";
import type { Short } from "../src/types";

const pool = { poolCash: 4000, poolShares: 80 }; // price £50
const input = (over: Partial<QuickInput>): QuickInput => ({ direction: "up", amount: 20, cash: 1000, pool, heldShares: 0, shortShares: 0, shortRoom: 500, ...over });
const short = (over: Partial<Short>): Short => ({
  id: "s1", ownerId: "u", ownerName: "U", stockId: "x", stockName: "X", shares: 4, status: "open", openPrice: 48, openProceeds: 190, openedAt: 1, openWeek: 1, borrowFeesPaid: 2, ...over,
});

describe("£ to shares", () => {
  it("selling for £X pays exactly £X", () => {
    expect(quoteSell(pool, sharesToSellFor(pool, 37.5), 0).netCash).toBeCloseTo(37.5, 9);
  });
  it("buying with £X gets the shares a buy would, and buying those back as a short costs £X", () => {
    expect(sharesBoughtFor(pool, 60)).toBeCloseTo(quoteBuy(pool, 60, 0).shares, 9);
    expect(quoteCloseShort(pool, sharesBoughtFor(pool, 60), 0).cost).toBeCloseTo(60, 9);
  });
  it("can't sell for more than the pool holds", () => {
    expect(sharesToSellFor(pool, 4000)).toBe(Infinity);
    expect(sharesToSellFor(pool, 9000)).toBe(Infinity);
  });
});

describe("no free money, and nothing that can't be undone", () => {
  const p = listingPool(1000, 50, DEFAULT_CONFIG.targetTradeSize, DEFAULT_CONFIG.targetImpact);
  it("buying at the party and selling afterwards loses the normal fee, whatever the size", () => {
    for (const amount of [20, 100, 500, 5000]) {
      const b = quoteBuy(p, amount, 0);
      const back = quoteSell({ poolCash: b.newPoolCash, poolShares: b.newPoolShares }, b.shares, DEFAULT_CONFIG.tradingFeePct);
      expect(back.netCash).toBeCloseTo(amount * (1 - DEFAULT_CONFIG.tradingFeePct), 6);
    }
  });
  it("shorting at the party and covering afterwards loses the normal fee", () => {
    for (const amount of [20, 100, 500]) {
      const o = quoteOpenShort(p, sharesToSellFor(p, amount), 0);
      const c = quoteCloseShort({ poolCash: o.newPoolCash, poolShares: o.newPoolShares }, o.shares, DEFAULT_CONFIG.tradingFeePct);
      expect(o.proceeds - c.cost).toBeCloseTo(amount - amount / (1 - DEFAULT_CONFIG.tradingFeePct), 6);
    }
  });
  it("however far £X of selling sinks a price, £X of ordinary buying (plus its fee) lifts it back", () => {
    let now = p;
    for (let i = 0; i < 40; i++) {
      const q = quoteSell(now, sharesToSellFor(now, 20), 0);
      now = { poolCash: q.newPoolCash, poolShares: q.newPoolShares };
    }
    expect(now.poolCash / now.poolShares).toBeLessThan(35);
    expect(quoteBuy(now, 800 / (1 - DEFAULT_CONFIG.tradingFeePct), DEFAULT_CONFIG.tradingFeePct).priceAfter).toBeCloseTo(50, 6);
  });
});

describe("planQuickTrade", () => {
  it("😀 buys, limited to your cash", () => {
    expect(planQuickTrade(input({}))).toEqual({ kind: "buy", cash: 20 });
    expect(planQuickTrade(input({ cash: 7.5 }))).toEqual({ kind: "buy", cash: 7.5 });
    expect(planQuickTrade(input({ cash: 0.99 }))).toMatchObject({ kind: "refused", reason: "noCash" });
  });
  it("😀 buys back a short first: part of it, or all of it and no more", () => {
    const part = planQuickTrade(input({ shortShares: 4 }));
    expect(part.kind).toBe("closeShort");
    expect(part).toMatchObject({ shares: expect.closeTo(sharesBoughtFor(pool, 20), 9) });
    expect(planQuickTrade(input({ shortShares: 0.1 }))).toEqual({ kind: "closeShort", shares: 0.1 });
  });
  it("😡 sells what you hold: £X of it, or all of it if it's worth less", () => {
    expect(planQuickTrade(input({ direction: "down", heldShares: 5 }))).toMatchObject({ kind: "sell", shares: expect.closeTo(sharesToSellFor(pool, 20), 9) });
    expect(planQuickTrade(input({ direction: "down", heldShares: 0.1 }))).toEqual({ kind: "sell", shares: 0.1 });
    // More than the whole pool: still just everything you hold.
    expect(planQuickTrade(input({ direction: "down", heldShares: 5, amount: 9000 }))).toEqual({ kind: "sell", shares: 5 });
  });
  it("😡 with no shares shorts, even with no cash, up to the limit", () => {
    expect(planQuickTrade(input({ direction: "down", cash: 0 }))).toMatchObject({ kind: "openShort", shares: expect.closeTo(sharesToSellFor(pool, 20), 9) });
    expect(planQuickTrade(input({ direction: "down", shortRoom: 10 }))).toMatchObject({ kind: "refused", reason: "shortLimit" });
    expect(planQuickTrade(input({ direction: "down", amount: 9000, shortRoom: 1e9 }))).toMatchObject({ kind: "refused", reason: "shortLimit" });
  });
  it("shortRoom is the cap less what's open, never negative", () => {
    expect(shortRoom(1000, 200, 0.5)).toBe(300);
    expect(shortRoom(1000, 800, 0.5)).toBe(0);
  });
});

describe("one short per stock", () => {
  it("adds up shares and proceeds, and averages the open price by shares", () => {
    expect(addToShort({ shares: 4, openPrice: 50, openProceeds: 200 }, 1, 45, 46)).toEqual({ shares: 5, openPrice: 49, openProceeds: 246 });
  });
  it("covers oldest first and splits the last short, conserving proceeds, fees and shares", () => {
    const a = short({ id: "old", openedAt: 1, shares: 2, openProceeds: 95, borrowFeesPaid: 1 });
    const b = short({ id: "new", openedAt: 2, shares: 4, openProceeds: 190, borrowFeesPaid: 2 });
    const plan = planCover([b, a], 3, pool);
    expect(plan.slices.map((s) => [s.shortId, s.shares])).toEqual([["old", 2], ["new", 1]]);
    expect(plan.slices[0].remaining).toBeNull();
    expect(plan.slices[1].remaining).toEqual({ shares: 3, openProceeds: 142.5, borrowFeesPaid: 1.5 });
    expect(plan.slices[1]).toMatchObject({ openProceeds: 47.5, borrowFeesPaid: 0.5 });
    // Same cost and pool as buying all 3 back at once.
    const once = quoteCloseShort(pool, 3, 0);
    expect(plan.cost).toBeCloseTo(once.cost, 9);
    expect(plan.newPool.poolCash).toBeCloseTo(once.newPoolCash, 9);
    for (const s of plan.slices) expect(s.realisedPnl).toBeCloseTo(s.openProceeds - s.cost - s.borrowFeesPaid, 12);
  });
});

describe("settings", () => {
  const listed = ["a", "b", "c"];
  it("checks only the keys given", () => {
    expect(validateBigScreenPatch({ cooldownSeconds: 0 }, listed)).toEqual({ ok: true, value: { cooldownSeconds: 0 } });
    expect(validateBigScreenPatch({ shownStockIds: ["b", "a", "b"], windowMinutes: 15 }, listed)).toEqual({ ok: true, value: { shownStockIds: ["b", "a"], windowMinutes: 15 } });
    expect(validateBigScreenPatch({ serverId: "123456" }, listed)).toEqual({ ok: true, value: {} });
  });
  it("rejects values out of bounds, unknown stocks, and too many or none", () => {
    for (const bad of [{ cooldownSeconds: 31 }, { cooldownSeconds: "2" }, { cooldownSeconds: NaN }, { windowMinutes: 0 }, { windowMinutes: 61 }, { shownStockIds: [] }, { shownStockIds: ["zz"] }, { shownStockIds: "a" }]) {
      expect(validateBigScreenPatch(bad, listed).ok).toBe(false);
    }
    const many = Array.from({ length: 13 }, (_, i) => `s${i}`);
    expect(validateBigScreenPatch({ shownStockIds: many }, many).ok).toBe(false);
  });
  it("defaults the time limit to 6 hours, within 1–12", () => {
    expect(validateTimeoutHours(undefined)).toEqual({ ok: true, value: 6 });
    expect(validateTimeoutHours(12)).toEqual({ ok: true, value: 12 });
    for (const bad of [0.5, 13, "6", NaN]) expect(validateTimeoutHours(bad).ok).toBe(false);
  });
  it("shows every listed stock, or the busiest 12", () => {
    const stocks = Array.from({ length: 14 }, (_, i) => ({ id: `s${String(i).padStart(2, "0")}`, listed: i !== 13, weekTradeCount: i }));
    const shown = defaultShownStocks(stocks);
    expect(shown).toHaveLength(12);
    expect(shown[0]).toBe("s12");
    expect(shown).not.toContain("s13"); // delisted
    expect(shown).not.toContain("s00"); // quietest
  });
  it("counts a session past its time as off", () => {
    const s = { active: true, endsAt: 100 } as BigScreenSession;
    expect(liveSession(s, 99)).toBe(s);
    expect(liveSession(s, 100)).toBeNull();
    expect(liveSession({ ...s, active: false }, 50)).toBeNull();
    expect(liveSession(undefined, 50)).toBeNull();
  });
  it("party codes round-trip, and junk is ignored", () => {
    const t = { serverId: "482915", sessionId: "Ab3dEf6hIj9kLm2nOp5q" };
    expect(parsePartyCode(partyCode(t.serverId, t.sessionId))).toEqual(t);
    for (const bad of [null, "", "482915", "082915-Ab3dEf6hIj9kLm2nOp5q", "482915-../../x", "482915-short"]) expect(parsePartyCode(bad)).toBeNull();
  });
});

describe("recap", () => {
  const stocks = [
    { id: "a", displayName: "Ann", price: 60 },
    { id: "b", displayName: "Ben", price: 40 },
    { id: "c", displayName: "Cat", price: 50 },
    { id: "d", displayName: "Dee", price: 75 }, // listed mid-party at £70
  ];
  const start = { a: 50, b: 50, c: 50, d: 70 };
  const t = (traderId: string, stockId: string, cashAmount: number, priceBefore: number, priceAfter: number) => ({ traderId, traderName: traderId.toUpperCase(), stockId, cashAmount, priceBefore, priceAfter });
  const trades = [t("u", "a", 100, 50, 66), t("v", "a", 50, 66, 60), t("u", "b", 80, 50, 38), t("u", "b", 10, 38, 40), t("v", "b", 1, 40, 40), t("w", "d", 30, 70, 75)];

  it("matches a hand-built trade list", () => {
    const r = recapBigScreen(trades, start, stocks, ["b", "a"]);
    expect(r.stocks.map((s) => s.stockId)).toEqual(["a", "b"]); // shown only, biggest riser first
    expect(r.stocks[0]).toMatchObject({ name: "Ann", startPrice: 50, endPrice: 60, high: 66, low: 50, trades: 2, volume: 150 });
    expect(r.stocks[0].change).toBeCloseTo(0.2, 12);
    expect(r.stocks[1]).toMatchObject({ high: 50, low: 38, trades: 3, volume: 91 });
    expect(r.topRiser?.stockId).toBe("a");
    expect(r.topFaller?.stockId).toBe("b");
    expect(r.mostTraded?.stockId).toBe("b");
    expect(r.mostActive).toEqual({ uid: "u", name: "U", trades: 3 });
    expect(r.totalTrades).toBe(6);
    expect(r.totalVolume).toBe(271);
    expect(bigScreenRecapText(r)).toBe(
      "The party's over: 6 trades worth £271.00. Biggest riser: Ann +20.0% (£50.00 → £60.00). Biggest faller: Ben −20.0% (£50.00 → £40.00). Most traded: Ben. Busiest trader: U with 3.",
    );
  });
  it("copes with nobody trading", () => {
    const r = recapBigScreen([], start, [{ id: "c", displayName: "Cat", price: 50 }], ["c"]);
    expect(r).toMatchObject({ topRiser: null, topFaller: null, mostTraded: null, mostActive: null, totalTrades: 0, totalVolume: 0 });
    expect(bigScreenRecapText(r)).toBe("The party's over. Nobody traded!");
  });
  it("Discord: the recap pings nobody, an IPO request pings only the admins", () => {
    const r = recapBigScreen(trades, start, [{ id: "a", displayName: "{@u} Ann", price: 60 }], ["a"]);
    expect(mentionUids(bigScreenRecapMessage(bigScreenRecapText(r), r.stocks))).toEqual([]);
    expect(mentionUids(ipoRequestMessage(["boss"], "{@u} Joe"))).toEqual(["boss"]);
  });
});
