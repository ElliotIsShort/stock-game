import { describe, expect, it } from "vitest";
import { claimCode, isUnclaimed, parseClaimCode, resolveStock, stockOfPlayer } from "../src/stocks";

const stocks = [
  { id: "alice", ownerId: "alice" },
  // Listed unclaimed, later claimed by bob: the id never changed.
  { id: "Xy12", ownerId: "bob" },
  { id: "Zz99", ownerId: null },
];

describe("stocks and their owners", () => {
  it("finds a player's stock by owner, not by id", () => {
    expect(stockOfPlayer(stocks, "alice")?.id).toBe("alice");
    expect(stockOfPlayer(stocks, "bob")?.id).toBe("Xy12");
    expect(stockOfPlayer(stocks, "Zz99")).toBeUndefined();
  });

  it("resolves either a stock id or a player uid", () => {
    expect(resolveStock(stocks, "Xy12")?.ownerId).toBe("bob");
    expect(resolveStock(stocks, "bob")?.id).toBe("Xy12");
    expect(resolveStock(stocks, "Zz99")?.ownerId).toBeNull();
    expect(resolveStock(stocks, "nobody")).toBeUndefined();
  });

  it("knows an unclaimed stock", () => {
    expect(isUnclaimed(stocks[2])).toBe(true);
    expect(isUnclaimed(stocks[1])).toBe(false);
  });

  it("round-trips invite codes and rejects anything else", () => {
    const target = { serverId: "482915", stockId: "aB3-_xYz" };
    expect(parseClaimCode(claimCode(target))).toEqual(target);
    for (const bad of [null, 42, "", "482915", "082915-abc", "48291-abc", "482915-", "482915-a/b", "482915-a b"]) {
      expect(parseClaimCode(bad)).toBeNull();
    }
  });
});
