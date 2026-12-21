import { describe, expect, it } from "vitest";
import { store } from "./store";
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
});
