import { describe, expect, it } from "vitest";
import { Store, store } from "./store";
import { seedDemo } from "./seed";
import { invoke } from "./backend";

describe("demo world", () => {
  it("seeds a playable game through the real functions code", async () => {
    store.persist = false;
    await seedDemo();
    const servers = store.query({ collection: "servers", filters: [], orders: [] });
    expect(servers.length).toBe(2);
    const main = servers.find((s) => s.data.name === "DYF")!;
    const id = main.path.split("/")[1];
    const players = store.query({ collection: `servers/${id}/players`, filters: [], orders: [] });
    const trades = store.query({ collection: `servers/${id}/trades`, filters: [], orders: [] });
    const posts = store.query({ collection: `servers/${id}/posts`, filters: [], orders: [] });
    const reports = store.query({ collection: `servers/${id}/weeklyReports`, filters: [], orders: [] });
    const series = store.query({ collection: `servers/${id}/netWorthSeries`, filters: [], orders: [] });
    const state = store.get(`servers/${id}/meta/state`) as { currentWeek: number; closesAt: number };
    console.log({ players: players.length, trades: trades.length, posts: posts.length, reports: reports.length, series: series.length, week: state.currentWeek, docs: store.size() });
    expect(players.length).toBe(8);
    expect(trades.length).toBeGreaterThan(40);
    expect(reports.length).toBe(3);
    expect(series.length).toBeGreaterThan(0);
    expect(state.currentWeek).toBe(4);
    expect(state.closesAt).toBeGreaterThan(Date.now());

    // A player can still trade afterwards, at real time.
    const stock = store.query({ collection: `servers/${id}/stocks`, filters: [{ field: "ownerId", op: "==", value: "demo-bob" }], orders: [] })[0];
    const res = await invoke<{ side: string }>("trade", { serverId: id, stockId: stock.path.split("/").pop(), side: "buy", amount: 10 }, "demo-alice");
    expect(res.side).toBe("buy");
    await invoke("touch", { serverId: id }, "demo-alice");
  });

  it("keeps running triggers after the seed (a trade records net-worth points)", async () => {
    await store.settle(); // nothing queued: must not stop later triggers
    const { id, stockOf } = main();
    const points = () => store.query({ collection: `servers/${id}/netWorthSeries`, filters: [{ field: "uid", op: "==", value: "demo-alice" }], orders: [] }).map((d) => d.data.updatedAt as number);
    const before = Math.max(0, ...points());
    await invoke("trade", { serverId: id, stockId: stockOf("demo-bob"), side: "buy", amount: 5 }, "demo-alice");
    await store.settle();
    expect(Math.max(...points())).toBeGreaterThan(before);
  });

  it("takes over another tab's world without losing its own unsaved writes", () => {
    const tab = new Store();
    tab.commit([{ type: "set", path: "a/1", data: { v: "old" } }, { type: "set", path: "a/2", data: { v: "old" } }]);
    tab.save();
    tab.commit([{ type: "set", path: "a/2", data: { v: "mine" } }]);
    tab.receive([["a/1", { v: "theirs" }], ["a/2", { v: "old" }], ["a/3", { v: "new" }]]);
    expect([1, 2, 3].map((i) => tab.get(`a/${i}`)?.v)).toEqual(["theirs", "mine", "new"]);
  });

  it("plays a whole Big Screen party: quick trades both ways, then back to normal", async () => {
    const { id, stockOf, stock, player } = main();
    const call = <T = any>(name: string, data: object, uid: string) => invoke<T>(name, { serverId: id, ...data }, uid);
    const bob = stockOf("demo-bob");
    // Someone with no position in Bob either way.
    const holds = (uid: string) => store.get(`servers/${id}/holdings/${uid}_${bob}`) !== undefined;
    const shorts = (uid: string) => store.query({ collection: `servers/${id}/shorts`, filters: [{ field: "ownerId", op: "==", value: uid }, { field: "stockId", op: "==", value: bob }, { field: "status", op: "==", value: "open" }], orders: [] });
    const joe = "demo-party-joe";
    await invoke("register", { displayName: "Joe" }, joe);
    await call("approvePlayer", { uid: joe }, "demo-admin");
    const cashBefore = player(joe).cash;
    const before = stock(bob);
    const prizeBefore = (store.get(`servers/${id}/meta/state`) as { prizePool: number }).prizePool;

    await call("startBigScreen", { cooldownSeconds: 0 }, "demo-admin");
    expect(await call("quickTrade", { stockId: bob, direction: "up", amount: 25 }, joe)).toMatchObject({ kind: "buy" });
    expect(await call("quickTrade", { stockId: bob, direction: "down", amount: 50 }, joe)).toMatchObject({ kind: "sell" });
    expect(holds(joe)).toBe(false);
    for (let i = 0; i < 3; i++) expect(await call("quickTrade", { stockId: bob, direction: "down", amount: 10 }, joe)).toMatchObject({ kind: "openShort" });
    expect(shorts(joe)).toHaveLength(1);
    expect(stock(bob).price).toBeLessThan(before.price);
    expect(await call("quickTrade", { stockId: bob, direction: "up", amount: 100 }, joe)).toMatchObject({ kind: "closeShort" });
    expect(shorts(joe)).toHaveLength(0);

    // With no fees, undoing everything puts the money, price and pool back exactly.
    expect(player(joe).cash).toBeCloseTo(cashBefore, 6);
    expect(stock(bob).price).toBeCloseTo(before.price, 6);
    expect(stock(bob).poolCash).toBeCloseTo(before.poolCash, 6);
    expect((store.get(`servers/${id}/meta/state`) as { prizePool: number }).prizePool).toBe(prizeBefore);

    const { recap } = await call("endBigScreen", {}, "demo-admin");
    expect(recap).toMatchObject({ totalTrades: 6, mostActive: { uid: joe, trades: 6 } });
    await expect(call("quickTrade", { stockId: bob, direction: "up", amount: 25 }, joe)).rejects.toThrow("party's over");
    expect((await call<{ fee: number }>("trade", { stockId: bob, side: "buy", amount: 10 }, joe)).fee).toBeGreaterThan(0);
  });
});

/** The main demo game (seeded by the first test). */
function main() {
  const id = store.query({ collection: "servers", filters: [{ field: "name", op: "==", value: "DYF" }], orders: [] })[0].path.split("/")[1];
  const stockOf = (uid: string) => store.query({ collection: `servers/${id}/stocks`, filters: [{ field: "ownerId", op: "==", value: uid }], orders: [] })[0].path.split("/").pop()!;
  const stock = (stockId: string) => store.get(`servers/${id}/stocks/${stockId}`) as { price: number; poolCash: number };
  const player = (uid: string) => store.get(`servers/${id}/players/${uid}`) as { cash: number };
  return { id, stockOf, stock, player };
}
