import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, partyCode, quoteBuy, sharesToSellFor, type BigScreenSession } from "@fsm/shared";
import { SERVER, call, clientRead, clientWrite, expectCallError, getDoc, listDocs, makeServer, patchDoc, setClosesAt, setServer, setupPlayers, signUp, sleep, tickScheduler, waitFor, wipeEmulators, type User } from "./helpers";

let alice: User; // admin + player
let bob: User;
let cara: User;
beforeEach(async () => {
  await wipeEmulators();
  [alice, bob, cara] = await setupPlayers("Alice", "Bob", "Cara");
});

const HOUR = 3_600_000;
const FEE = DEFAULT_CONFIG.tradingFeePct;
/** No cooldown unless a test wants one, so taps can follow each other. */
const start = (data: Record<string, unknown> = {}): Promise<BigScreenSession> => call(alice, "startBigScreen", { cooldownSeconds: 0, ...data });
const session = () => getDoc<BigScreenSession>("meta/bigScreen");
const stock = (u: User) => getDoc(`stocks/${u.uid}`);
const player = (u: User) => getDoc(`players/${u.uid}`);
const tap = (u: User, on: User, direction: "up" | "down", amount = 20) => call(u, "quickTrade", { stockId: on.uid, direction, amount });
const shortsOf = async (u: User, status = "open") => (await listDocs("shorts")).filter((s) => s.ownerId === u.uid && s.status === status);
const systemPosts = async (serverId?: string) => (await listDocs("posts", serverId)).filter((p) => p.system).map((p) => p.text as string);
const outbox = async (kind: string) => (await listDocs("discordOutbox")).filter((d) => d.kind === kind);

describe("starting, changing and ending", () => {
  it("is admin only, and one at a time", async () => {
    await expectCallError(call(bob, "startBigScreen"), "PERMISSION_DENIED");
    await expectCallError(call(null, "startBigScreen"), "UNAUTHENTICATED");
    await start();
    await expectCallError(start(), "FAILED_PRECONDITION");
    await expectCallError(call(bob, "updateBigScreen", { cooldownSeconds: 5 }), "PERMISSION_DENIED");
    await expectCallError(call(bob, "endBigScreen"), "PERMISSION_DENIED");
    await call(alice, "endBigScreen");
    await expectCallError(call(alice, "endBigScreen"), "FAILED_PRECONDITION");
    await expectCallError(call(alice, "updateBigScreen", { cooldownSeconds: 5 }), "FAILED_PRECONDITION");
  });

  it("validates its settings", async () => {
    for (const bad of [{ cooldownSeconds: 31 }, { windowMinutes: 0 }, { timeoutHours: 13 }, { shownStockIds: [] }, { shownStockIds: ["nobody"] }]) {
      await expectCallError(start(bad), "INVALID_ARGUMENT");
    }
    expect(await session()).toBeNull();
  });

  it("records the start, and changes nothing about any stock", async () => {
    const before = await listDocs("stocks");
    const s = await call<BigScreenSession>(alice, "startBigScreen");
    expect(s).toMatchObject({ active: true, startedBy: alice.uid, windowMinutes: 5, cooldownSeconds: 2 });
    expect([...s.shownStockIds].sort()).toEqual([alice.uid, bob.uid, cara.uid].sort());
    expect(s.startPrices).toEqual(Object.fromEntries(before.map((x) => [x.id, x.price])));
    expect(s.endsAt - s.startedAt).toBe(6 * HOUR);
    expect((await getDoc(`servers/${SERVER}`)).bigScreenEndsAt).toBe(s.endsAt);
    await call(alice, "endBigScreen");
    expect(await listDocs("stocks")).toEqual(before);
    expect((await getDoc(`servers/${SERVER}`)).bigScreenEndsAt).toBeUndefined();
    const audit = (await listDocs("auditLog")).map((e) => e.action);
    expect(audit).toContain("startBigScreen");
    expect(audit).toContain("endBigScreen");
  });

  it("can change the shown stocks and cooldown live", async () => {
    await start();
    await call(alice, "updateBigScreen", { shownStockIds: [bob.uid], cooldownSeconds: 10 });
    expect(await session()).toMatchObject({ shownStockIds: [bob.uid], cooldownSeconds: 10, windowMinutes: 5 });
    await expectCallError(call(alice, "updateBigScreen", { cooldownSeconds: 99 }), "INVALID_ARGUMENT");
    await expectCallError(call(alice, "updateBigScreen", {}), "INVALID_ARGUMENT");
  });

  it("members can read the session; strangers can't, and nobody can write it", async () => {
    await start();
    expect(await clientRead(bob, "meta/bigScreen")).toBe(200);
    expect(await clientRead(await signUp("stranger"), "meta/bigScreen")).toBe(403);
    expect(await clientWrite(bob, "meta/bigScreen", { active: false })).toBe(403);
  });
});

describe("fees", () => {
  it("are off for every kind of trade during the party, and back straight after", async () => {
    await start();
    const buy = await call(bob, "trade", { stockId: cara.uid, side: "buy", amount: 100 });
    const sell = await call(bob, "trade", { stockId: cara.uid, side: "sell", amount: buy.shares / 2 });
    const short = await call(bob, "openShort", { stockId: alice.uid, shares: 1 });
    await call(bob, "closeShort", { shortId: short.id });
    expect(buy.fee).toBe(0);
    expect(sell.fee).toBe(0);
    const { sessionId } = (await session())!;
    const trades = await listDocs("trades");
    expect(trades).toHaveLength(4);
    for (const t of trades) {
      expect(t.fee).toBe(0);
      expect(t.bigScreenSessionId).toBe(sessionId);
      expect(t.quick).toBe(false); // set, so the feed can still find it
    }
    expect(await getDoc("meta/state")).toMatchObject({ prizePool: 0, weekFees: 0 });

    await call(alice, "endBigScreen");
    const after = await call(bob, "trade", { stockId: cara.uid, side: "buy", amount: 100 });
    expect(after.fee).toBeCloseTo(100 * FEE, 9);
    expect(after.bigScreenSessionId).toBeUndefined();
    expect((await getDoc("meta/state")).prizePool).toBeCloseTo(100 * FEE, 9);
  });

  it("buying at the party and selling afterwards makes nothing: it costs the normal fee", async () => {
    await start();
    const buy = await call(bob, "trade", { stockId: cara.uid, side: "buy", amount: 500 });
    await call(alice, "endBigScreen");
    await call(bob, "trade", { stockId: cara.uid, side: "sell", amount: buy.shares });
    expect((await player(bob)).cash).toBeCloseTo(1000 - 500 * FEE, 4);
  });
});

describe("quickTrade", () => {
  it("only works during a party", async () => {
    const err = await expectCallError(tap(bob, cara, "up"), "FAILED_PRECONDITION");
    expect(err.details).toMatchObject({ reason: "noParty" });
  });

  it("refuses bad input, strangers and your own stock", async () => {
    await start();
    await expectCallError(tap(bob, bob, "up"), "PERMISSION_DENIED");
    await expectCallError(tap(bob, cara, "sideways" as "up"), "INVALID_ARGUMENT");
    await expectCallError(tap(bob, cara, "up", 0.5), "INVALID_ARGUMENT");
    await expectCallError(tap(bob, cara, "up", 10_001), "INVALID_ARGUMENT");
    await expectCallError(call(bob, "quickTrade", { stockId: "nobody", direction: "up", amount: 5 }), "NOT_FOUND");
    await expectCallError(tap(await signUp("stranger"), cara, "up"), "PERMISSION_DENIED");
  });

  it("😀 buys the amount, and the trade can carry a post", async () => {
    const before = await stock(cara);
    await start();
    const res = await tap(bob, cara, "up", 25);
    expect(res).toMatchObject({ kind: "buy", cash: 25 });
    expect(res.shares).toBeCloseTo(quoteBuy(before, 25, 0).shares, 9);
    expect((await player(bob)).cash).toBe(975);
    expect((await stock(cara)).price).toBe(res.priceAfter);
    expect(await getDoc(`trades/${res.tradeId}`)).toMatchObject({ quick: true, side: "buy", bigScreenSessionId: (await session())!.sessionId });
    const post = await call(bob, "createPost", { text: "Great speech", linkedTradeId: res.tradeId });
    expect((await getDoc(`trades/${res.tradeId}`)).linkedPostId).toBe(post.id);
  });

  it("😀 with too little cash spends what's left, and refuses under £1", async () => {
    await start();
    await patchDoc(`players/${bob.uid}`, { cash: 12 });
    expect(await tap(bob, cara, "up", 25)).toMatchObject({ kind: "buy", cash: 12 });
    const err = await expectCallError(tap(bob, cara, "up", 25), "FAILED_PRECONDITION");
    expect(err.details).toMatchObject({ reason: "noCash" });
  });

  it("😡 sells part of a holding, then the rest, then shorts", async () => {
    await start();
    await tap(bob, cara, "up", 30);
    const part = await tap(bob, cara, "down", 20);
    expect(part).toMatchObject({ kind: "sell", cash: expect.closeTo(20, 6) });
    const rest = await tap(bob, cara, "down", 20);
    expect(rest).toMatchObject({ kind: "sell", cash: expect.closeTo(10, 6) });
    expect(await getDoc(`holdings/${bob.uid}_${cara.uid}`)).toBeNull();
    // Everything bought and sold at the party with no fee: exactly back where he started.
    expect((await player(bob)).cash).toBeCloseTo(1000, 6);
    const before = await stock(cara);
    const short = await tap(bob, cara, "down", 20);
    expect(short).toMatchObject({ kind: "openShort", cash: expect.closeTo(20, 6) });
    expect(short.shares).toBeCloseTo(sharesToSellFor(before, 20), 9);
  });

  it("repeated 😡 taps build ONE short; 😀 taps buy it back a bit at a time, then buy", async () => {
    const before = await stock(cara);
    await start();
    for (let i = 0; i < 3; i++) await tap(bob, cara, "down", 20);
    const open = await shortsOf(bob);
    expect(open).toHaveLength(1);
    expect(open[0].openProceeds).toBeCloseTo(60, 6);
    expect((await player(bob)).cash).toBeCloseTo(1060, 6);

    expect(await tap(bob, cara, "up", 45)).toMatchObject({ kind: "closeShort", cash: expect.closeTo(45, 6) });
    expect(await shortsOf(bob)).toHaveLength(1);
    expect(await tap(bob, cara, "up", 45)).toMatchObject({ kind: "closeShort", cash: expect.closeTo(15, 6) });
    expect(await shortsOf(bob)).toHaveLength(0);
    const closed = await shortsOf(bob, "closed");
    expect(closed.reduce((a, s) => a + s.shares, 0)).toBeCloseTo(open[0].shares, 9);
    expect(closed.reduce((a, s) => a + s.realisedPnl, 0)).toBeCloseTo(0, 6);
    expect((await player(bob)).cash).toBeCloseTo(1000, 6);
    const after = await stock(cara);
    expect(after.price).toBeCloseTo(before.price, 6);
    expect(after.poolCash).toBeCloseTo(before.poolCash, 6);
    expect(await tap(bob, cara, "up", 45)).toMatchObject({ kind: "buy", cash: 45 });
  });

  it("adds to a short opened the normal way, and leaves shorts on other stocks alone", async () => {
    const mine = await call(bob, "openShort", { stockId: cara.uid, shares: 1 });
    const other = await call(bob, "openShort", { stockId: alice.uid, shares: 1 });
    await start();
    await tap(bob, cara, "down", 20);
    expect(await shortsOf(bob)).toHaveLength(2);
    expect((await getDoc(`shorts/${mine.id}`)).shares).toBeGreaterThan(1);
    expect((await getDoc(`shorts/${other.id}`)).shares).toBe(1);
  });

  it("refuses a short past the normal limit", async () => {
    await start();
    const err = await expectCallError(tap(bob, cara, "down", 2000), "FAILED_PRECONDITION");
    expect(err.details).toMatchObject({ reason: "shortLimit" });
    expect(await shortsOf(bob)).toHaveLength(0);
    // The same limit as a normal short.
    await expectCallError(call(bob, "openShort", { stockId: cara.uid, shares: 60 }), "FAILED_PRECONDITION");
  });

  it("enforces the cooldown per player, for quick trades only", async () => {
    await start({ cooldownSeconds: 30 });
    await tap(bob, cara, "up");
    const err = await expectCallError(tap(bob, alice, "up"), "FAILED_PRECONDITION");
    expect(err.details).toMatchObject({ reason: "cooldown" });
    expect(err.details.retryInMs).toBeGreaterThan(20_000);
    expect(err.details.retryInMs).toBeLessThanOrEqual(30_000);
    await tap(alice, cara, "up"); // someone else
    await call(bob, "trade", { stockId: cara.uid, side: "buy", amount: 5 }); // a normal trade
  });

  it("keeps every simultaneous tap from different players", async () => {
    await start();
    await Promise.all([tap(alice, cara, "up", 10), tap(bob, cara, "up", 10), tap(alice, bob, "up", 10), tap(cara, bob, "down", 10)]);
    expect(await listDocs("trades")).toHaveLength(4);
  });
});

describe("Discord", () => {
  it("is quiet about trades and records during the party, then posts one recap", async () => {
    // A stock that has been through a close, with records set, so a new high would normally be posted.
    await call(bob, "trade", { stockId: cara.uid, side: "buy", amount: 10 });
    await call(alice, "runWeeklyClose", { expectedWeek: 1 });
    await start();
    await call(bob, "trade", { stockId: cara.uid, side: "buy", amount: 600 });
    expect(await outbox("bigTrade")).toHaveLength(0);
    expect(await outbox("allTimeHigh")).toHaveLength(0);
    // The record still counts, and isn't used up.
    const s = await stock(cara);
    expect(s.allTimeHigh).toBe(s.price);
    expect(s.athAnnouncedWeek).toBeUndefined();

    await call(alice, "endBigScreen");
    const recap = await outbox("bigScreenRecap");
    expect(recap).toHaveLength(1);
    expect(recap[0].priority).toBe("high");
    await call(alice, "trade", { stockId: cara.uid, side: "buy", amount: 600 });
    expect(await outbox("bigTrade")).toHaveLength(1);
    expect(await outbox("allTimeHigh")).toHaveLength(1);
  });
});

describe("the recap", () => {
  it("covers the session's trades only, in the feed and on the session", async () => {
    await call(cara, "trade", { stockId: alice.uid, side: "buy", amount: 50 }); // before the party
    await start({ shownStockIds: [cara.uid] });
    await tap(bob, cara, "up", 50);
    await tap(bob, cara, "up", 50);
    await tap(alice, bob, "down", 30);
    const { recap } = await call(alice, "endBigScreen");
    expect(recap).toMatchObject({ totalTrades: 3, totalVolume: expect.closeTo(130, 6), mostActive: { uid: bob.uid, name: "Bob", trades: 2 } });
    expect(recap.stocks.map((s: { stockId: string }) => s.stockId)).toEqual([cara.uid]);
    expect(recap.topRiser.stockId).toBe(cara.uid);
    expect(recap.topFaller.stockId).toBe(bob.uid);
    expect(recap.stocks[0].endPrice).toBe((await stock(cara)).price);
    expect(await session()).toMatchObject({ active: false, endReason: "admin", recap: { totalTrades: 3 } });
    expect((await systemPosts()).filter((t) => t.startsWith("🎉 The party's over: 3 trades worth £130.00."))).toHaveLength(1);
    // A normal trade afterwards doesn't belong to it.
    await call(bob, "trade", { stockId: cara.uid, side: "buy", amount: 5 });
    expect((await session())!.recap!.totalTrades).toBe(3);
  });

  it("a stock listed mid-party counts from its listing price, and a delisted one leaves the TV", async () => {
    await start();
    const { stockId, listingPrice } = await call(alice, "listUnclaimedStock", { displayName: "Newbie" });
    expect((await session())!.startPrices[stockId]).toBe(listingPrice);
    await call(alice, "delistPlayer", { uid: cara.uid });
    expect((await session())!.shownStockIds).not.toContain(cara.uid);
    expect((await session())!.active).toBe(true);
  });
});

describe("ending by itself", () => {
  it("the scheduler ends it once the time limit passes, not before", async () => {
    await start({ timeoutHours: 1 });
    await tickScheduler();
    expect((await session())!.active).toBe(true);
    const past = Date.now() - 1000;
    await patchDoc("meta/bigScreen", { endsAt: past });
    await patchDoc(`servers/${SERVER}`, { bigScreenEndsAt: past });
    // Already counts as over, even before the scheduler gets to it.
    expect((await call(bob, "trade", { stockId: cara.uid, side: "buy", amount: 100 })).fee).toBeGreaterThan(0);
    await tickScheduler();
    expect(await session()).toMatchObject({ active: false, endReason: "timeout" });
    await tickScheduler();
    expect(await outbox("bigScreenRecap")).toHaveLength(1);
  });

  it("never runs past the weekly close, and won't start right before it", async () => {
    const closesAt = Date.now() + 2 * HOUR;
    await setClosesAt(closesAt);
    expect((await start()).endsAt).toBe(closesAt);
    await call(alice, "endBigScreen");
    await setClosesAt(Date.now() + 60_000);
    await expectCallError(start(), "FAILED_PRECONDITION");
  });

  it("a weekly close ends the party first, with its recap in the week it was in", async () => {
    await start();
    await tap(bob, cara, "up", 50);
    await expectCallError(call(alice, "runWeeklyClose", { expectedWeek: 7 }), "FAILED_PRECONDITION");
    expect((await session())!.active).toBe(true); // a close that doesn't happen doesn't end it
    expect((await call(alice, "runWeeklyClose", { expectedWeek: 1 })).closed).toBe(true);
    expect(await session()).toMatchObject({ active: false, endReason: "weeklyClose", recap: { totalTrades: 1 } });
    const recap = (await listDocs("posts")).find((p) => p.text.startsWith("🎉 The party's over"));
    expect(recap.week).toBe(1);
    expect(recap.party).toMatchObject({ event: "recap" });
    expect((await getDoc("meta/state")).currentWeek).toBe(2);
  });

  it("each new party remembers the ones before it", async () => {
    const a = await start();
    await call(alice, "endBigScreen");
    const b = await start();
    await call(alice, "endBigScreen");
    const c = await start();
    expect(a.past).toEqual([]);
    expect(c.past!.map((p) => p.sessionId)).toEqual([b.sessionId, a.sessionId]);
    expect(c.past![0].endedAt).toBeGreaterThanOrEqual(b.startedAt);
  });

  it("archiving ends it, and a reset clears it", async () => {
    await start();
    await call(alice, "archiveServer");
    expect(await session()).toMatchObject({ active: false, endReason: "archived" });
    await call(alice, "unarchiveServer");
    await start();
    await call(alice, "resetGame", { confirm: "RESET" });
    expect(await session()).toBeNull();
    expect((await getDoc(`servers/${SERVER}`)).bigScreenEndsAt).toBeUndefined();
  });
});

describe("sign-ups at the party", () => {
  it("are announced only in the party whose code they came with", async () => {
    const main = SERVER;
    const other = await makeServer(alice, "Other", { switchTo: false });
    await call(alice, "addPlayerToServer", { uid: alice.uid, serverId: other });
    await call(alice, "listUnclaimedStock", { displayName: "Zed", serverId: other });
    const s = await start();
    await call(alice, "startBigScreen", { serverId: other });

    const joe = await signUp("joe");
    await call(joe, "register", { displayName: "Joe Bloggs", party: partyCode(main, s.sessionId) });
    expect(await systemPosts(main)).toContain("📈 Joe Bloggs has requested an IPO");
    expect((await systemPosts(other)).some((t) => t.includes("IPO"))).toBe(false);
    const notes = (await listDocs("notifications", main)).filter((n) => n.kind === "registration");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ uid: alice.uid, link: "/admin/", read: false });
    expect((await outbox("ipoRequest"))[0]).toMatchObject({ priority: "high" });
    // Still an ordinary pending sign-up.
    expect((await getDoc(`registrations/${joe.uid}`)).status).toBe("pending");
    setServer(main);
  });

  it("no code, a wrong code or a finished party: the sign-up works, with no announcement", async () => {
    const s = await start();
    await call(await signUp("ann"), "register", { displayName: "Ann" });
    await call(await signUp("ben"), "register", { displayName: "Ben", party: partyCode(SERVER, "Ab3dEf6hIj9kLm2nOp5q") });
    await call(await signUp("cat"), "register", { displayName: "Cat", party: "junk" });
    await call(alice, "endBigScreen");
    await call(await signUp("dee"), "register", { displayName: "Dee", party: partyCode(SERVER, s.sessionId) });
    expect((await listDocs("registrations")).filter((r) => r.status === "pending")).toHaveLength(4);
    expect((await systemPosts()).some((t) => t.includes("IPO"))).toBe(false);
  });
});

describe("margin at a party", () => {
  it("still works: starting or ending one doesn't move anyone's margin, but trades do", async () => {
    await call(bob, "openShort", { stockId: cara.uid, shares: 9 });
    await start();
    await call(alice, "endBigScreen");
    await sleep(500);
    expect((await player(bob)).marginCall).toBeUndefined();
    await patchDoc(`players/${bob.uid}`, { cash: 10 });
    await start();
    await tap(alice, cara, "up", 20);
    await waitFor(async () => (await player(bob)).marginCall, 15_000, "Bob's margin call");
  });
});
