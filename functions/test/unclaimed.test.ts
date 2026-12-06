import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, claimCode, startingCash } from "@fsm/shared";
import { SERVER, call, expectCallError, getDoc, jpegDataUrl, listDocs, registerUser, setupPlayers, wipeEmulators, type User } from "./helpers";

let alice: User; // admin
let bob: User;
beforeEach(async () => {
  await wipeEmulators();
  [alice, bob] = await setupPlayers("Alice", "Bob");
});

const { bonusRate, weeklyAllowance } = DEFAULT_CONFIG;

/** List an unclaimed stock as the admin and return its doc. */
async function listDee(extra: Record<string, unknown> = {}) {
  const res = await call(alice, "listUnclaimedStock", { displayName: "Dee Jones", ...extra });
  return { res, stock: await getDoc(`stocks/${res.stockId}`) };
}

describe("unclaimed stocks: listing", () => {
  it("lists a stock with no owner, at the usual price and pool, with the admin's ticker and photo", async () => {
    const photo = jpegDataUrl();
    const { res, stock } = await listDee({ ticker: "dj", photo });
    expect(res).toMatchObject({ displayName: "Dee Jones", ticker: "DJ", listingPrice: 50 });
    expect(stock).toMatchObject({ id: res.stockId, ownerId: null, displayName: "Dee Jones", listed: true, ticker: "DJ", price: 50 });
    expect(res.stockId).not.toBe(alice.uid);
    // Same pool depth as the players' stocks (same average net worth, no newcomer).
    expect(stock.poolCash).toBeCloseTo((await getDoc(`stocks/${bob.uid}`)).poolCash, 6);
    expect((await getDoc(`photos/${res.stockId}`)).dataUrl).toBe(photo);
    // No player, no membership: it is only a stock.
    expect(await getDoc(`players/${res.stockId}`)).toBeNull();
    expect((await listDocs("posts")).some((p) => p.system && p.taggedStockId === res.stockId && p.text.includes("$DJ"))).toBe(true);
    const outbox = (await listDocs("discordOutbox")).find((d) => d.kind === "listing" && d.message.title.includes("Dee Jones"));
    expect(outbox.message.ping).toBe("Dee Jones is now on the market.");
  });

  it("is admin-only, and names and tickers stay unique", async () => {
    await expectCallError(call(bob, "listUnclaimedStock", { displayName: "Dee Jones" }), "PERMISSION_DENIED");
    await expectCallError(call(alice, "listUnclaimedStock", { displayName: "bob" }), "ALREADY_EXISTS");
    await listDee();
    await expectCallError(call(alice, "listUnclaimedStock", { displayName: "dee jones" }), "ALREADY_EXISTS");
    await expectCallError(call(alice, "listUnclaimedStock", { displayName: "Someone Else", ticker: "DEE" }), "ALREADY_EXISTS");
    await expectCallError(call(alice, "listUnclaimedStock", { displayName: "Someone Else", ticker: "toolong" }), "INVALID_ARGUMENT");
  });

  it("lets the admin change an unclaimed stock's ticker, photo and name, but never set an owned stock's photo", async () => {
    const { res } = await listDee();
    await expectCallError(call(bob, "setTicker", { ticker: "DJ", stockId: res.stockId }), "PERMISSION_DENIED");
    await expectCallError(call(bob, "setStockPhoto", { photo: jpegDataUrl(), stockId: res.stockId }), "PERMISSION_DENIED");

    expect(await call(alice, "setTicker", { ticker: "DJ", stockId: res.stockId })).toMatchObject({ ticker: "DJ", changed: true });
    await call(alice, "setStockPhoto", { photo: jpegDataUrl(), stockId: res.stockId });
    expect(await getDoc(`photos/${res.stockId}`)).not.toBeNull();
    await call(alice, "setStockPhoto", { photo: null, stockId: res.stockId });
    expect(await getDoc(`photos/${res.stockId}`)).toBeNull();
    // Owned stocks: the admin may still only remove.
    await expectCallError(call(alice, "setStockPhoto", { photo: jpegDataUrl(), stockId: bob.uid }), "INVALID_ARGUMENT");

    await call(bob, "trade", { stockId: res.stockId, side: "buy", amount: 50 });
    await expectCallError(call(alice, "renamePlayer", { stockId: res.stockId, displayName: "Bob" }), "ALREADY_EXISTS");
    expect(await call(alice, "renamePlayer", { stockId: res.stockId, displayName: "Dee J" })).toMatchObject({ from: "Dee Jones", to: "Dee J" });
    expect((await getDoc(`stocks/${res.stockId}`)).displayName).toBe("Dee J");
    expect((await listDocs("trades")).find((t) => t.stockId === res.stockId).stockName).toBe("Dee J");
  });
});

describe("unclaimed stocks: trading and the weekly close", () => {
  it("trades and shorts like any other stock", async () => {
    const { res } = await listDee();
    const buy = await call(bob, "trade", { stockId: res.stockId, side: "buy", amount: 200 });
    expect(buy.priceAfter).toBeGreaterThan(50);
    const short = await call(alice, "openShort", { stockId: res.stockId, shares: 1 });
    expect(short).toMatchObject({ stockId: res.stockId, status: "open" });
    await call(alice, "closeShort", { shortId: short.id });
    await call(bob, "createPost", { text: "Dee to the moon", taggedStockId: res.stockId });
    await call(bob, "trade", { stockId: res.stockId, side: "sell", amount: buy.shares });
    expect(await getDoc(`holdings/${bob.uid}_${res.stockId}`)).toBeNull();
  });

  it("pays no CEO bonus on it and gives it no award; all-time highs are still announced", async () => {
    const { res } = await listDee();
    // The unclaimed stock is the week's biggest mover by far.
    await call(bob, "trade", { stockId: res.stockId, side: "buy", amount: 600 });
    await call(bob, "trade", { stockId: alice.uid, side: "buy", amount: 50 });
    const held = await getDoc(`holdings/${bob.uid}_${alice.uid}`);
    const aliceStock = await getDoc(`stocks/${alice.uid}`);

    await call(alice, "runWeeklyClose", { expectedWeek: 1 });
    const report = await getDoc("weeklyReports/week-0001");
    // Only Alice's stock earns a bonus.
    expect(report.money.bonusesPaid).toBeCloseTo(bonusRate * held.shares * aliceStock.price, 6);
    expect((await getDoc(`players/${alice.uid}`)).totalBonus).toBeCloseTo(report.money.bonusesPaid, 6);
    const mover = report.highlights.awards.find((a: { key: string }) => a.key === "biggestMover");
    expect(mover).toMatchObject({ playerId: alice.uid, stockId: alice.uid });
    // It is still in the market's price stats.
    expect(report.prices.stocks.some((s: { stockId: string }) => s.stockId === res.stockId)).toBe(true);

    await call(bob, "trade", { stockId: res.stockId, side: "buy", amount: 100 });
    const high = (await listDocs("discordOutbox")).find((d) => d.kind === "allTimeHigh");
    expect(high.message.ping).toBe("Dee Jones just hit an all-time high.");
  });
});

describe("unclaimed stocks: claiming at approval", () => {
  it("ties a new sign-up to the stock: usual cash, the stock's name, price and holders, and no back-paid bonus", async () => {
    const { res } = await listDee({ photo: jpegDataUrl() });
    await call(bob, "trade", { stockId: res.stockId, side: "buy", amount: 300 });
    await call(alice, "runWeeklyClose", { expectedWeek: 1 });
    const before = await getDoc(`stocks/${res.stockId}`);
    const stocksBefore = (await listDocs("stocks")).length;

    const dee = await registerUser("Deirdre");
    const approved = await call(alice, "approvePlayer", { uid: dee.uid, claimStockId: res.stockId });
    expect(approved).toMatchObject({ claimed: true, stockId: res.stockId, displayName: "Dee Jones", startingCash: startingCash(2, DEFAULT_CONFIG) });

    // Treated like any newcomer in week 2: catch-up cash, nothing else.
    const player = await getDoc(`players/${dee.uid}`);
    expect(player).toMatchObject({ displayName: "Dee Jones", cash: 1000 + weeklyAllowance, joinWeek: 2, totalBonus: 0, totalAllowances: 0, isActive: true });
    // The stock is the same stock: same id, price, pool, ticker and photo. No second one was listed.
    const after = await getDoc(`stocks/${res.stockId}`);
    expect(after).toMatchObject({ ownerId: dee.uid, price: before.price, poolCash: before.poolCash, poolShares: before.poolShares, ticker: before.ticker, listPrice: 50, listedWeek: 1 });
    expect(await getDoc(`stocks/${dee.uid}`)).toBeNull();
    expect((await listDocs("stocks")).length).toBe(stocksBefore);
    expect(await getDoc(`photos/${res.stockId}`)).not.toBeNull();
    expect((await getDoc(`holdings/${bob.uid}_${res.stockId}`)).shares).toBeGreaterThan(0);
    expect(await getDoc(`registrations/${dee.uid}`)).toMatchObject({ status: "approved", displayName: "Deirdre" });
    expect((await getDoc(`users/${dee.uid}`)).serverIds).toEqual([SERVER]);
    expect((await listDocs("posts")).some((p) => p.system && p.text.startsWith("Dee Jones has joined the market and taken over $DEE"))).toBe(true);
    expect((await listDocs("discordOutbox")).some((d) => d.kind === "claim")).toBe(true);

    // It is theirs now: they can't trade or short it, but can set its ticker (no cooldown carried over) and photo.
    await expectCallError(call(dee, "trade", { stockId: res.stockId, side: "buy", amount: 10 }), "PERMISSION_DENIED");
    await expectCallError(call(dee, "openShort", { stockId: res.stockId, shares: 1 }), "PERMISSION_DENIED");
    expect(await call(dee, "setTicker", { ticker: "DEEJ" })).toMatchObject({ ticker: "DEEJ", changed: true });
    await call(dee, "setStockPhoto", { photo: null });
    expect(await getDoc(`photos/${res.stockId}`)).toBeNull();
    await expectCallError(call(alice, "setStockPhoto", { photo: jpegDataUrl(), stockId: res.stockId }), "INVALID_ARGUMENT");
    // They trade everyone else as normal.
    await call(dee, "trade", { stockId: bob.uid, side: "buy", amount: 100 });

    // From the next close they earn the CEO bonus on what others hold.
    const held = await getDoc(`holdings/${bob.uid}_${res.stockId}`);
    const stock = await getDoc(`stocks/${res.stockId}`);
    await call(alice, "runWeeklyClose", { expectedWeek: 2 });
    expect((await getDoc(`players/${dee.uid}`)).totalBonus).toBeCloseTo(bonusRate * held.shares * stock.price, 6);
  });

  it("refuses a second stock under an unclaimed stock's name, and a claim on a stock that has an owner", async () => {
    const { res } = await listDee();
    const dee = await registerUser("Dee Jones");
    // Without the claim this would list a duplicate "Dee Jones".
    const err = await expectCallError(call(alice, "approvePlayer", { uid: dee.uid }), "ALREADY_EXISTS");
    expect(err.message).toContain("unclaimed stock");
    await expectCallError(call(alice, "approvePlayer", { uid: dee.uid, claimStockId: bob.uid }), "FAILED_PRECONDITION");
    await expectCallError(call(alice, "approvePlayer", { uid: dee.uid, claimStockId: "nope" }), "NOT_FOUND");
    await expectCallError(call(bob, "approvePlayer", { uid: dee.uid, claimStockId: res.stockId }), "PERMISSION_DENIED");
    expect(await getDoc(`registrations/${dee.uid}`)).toMatchObject({ status: "pending" });
    await call(alice, "approvePlayer", { uid: dee.uid, claimStockId: res.stockId });
    // Claimed once: nobody else can take it.
    const other = await registerUser("Other");
    await expectCallError(call(alice, "approvePlayer", { uid: other.uid, claimStockId: res.stockId }), "FAILED_PRECONDITION");
  });

  it("remembers an invite link's stock on the registration, and ignores a bad code", async () => {
    const { res } = await listDee();
    const dee = await registerUser("Someone");
    expect((await getDoc(`registrations/${dee.uid}`)).claim).toBeUndefined();
    await call(alice, "rejectPlayer", { uid: dee.uid });
    await call(dee, "register", { displayName: "Dee", claim: claimCode({ serverId: SERVER, stockId: res.stockId }) });
    expect((await getDoc(`registrations/${dee.uid}`)).claim).toEqual({ serverId: SERVER, stockId: res.stockId });

    // Codes for an owned stock, a missing stock or nonsense are dropped, not errors.
    for (const [name, claim] of [["One", claimCode({ serverId: SERVER, stockId: bob.uid })], ["Two", claimCode({ serverId: SERVER, stockId: "missing" })], ["Three", "rubbish"]]) {
      const u = await registerUser(name);
      await call(alice, "rejectPlayer", { uid: u.uid });
      await call(u, "register", { displayName: name, claim });
      expect((await getDoc(`registrations/${u.uid}`)).claim).toBeUndefined();
    }

    await call(alice, "approvePlayer", { uid: dee.uid, claimStockId: res.stockId });
    expect((await getDoc(`registrations/${dee.uid}`)).claim).toBeUndefined();
  });
});

describe("unclaimed stocks: leaving and delisting", () => {
  it("makes a player's stock unclaimed only when the admin says so: it keeps trading and can be claimed again", async () => {
    await call(alice, "trade", { stockId: bob.uid, side: "buy", amount: 100 });
    await expectCallError(call(bob, "unclaimStock", { stockId: bob.uid }), "PERMISSION_DENIED");
    const res = await call(alice, "unclaimStock", { uid: bob.uid });
    expect(res).toMatchObject({ stockId: bob.uid, formerOwnerId: bob.uid });
    expect(await getDoc(`stocks/${bob.uid}`)).toMatchObject({ ownerId: null, listed: true });
    expect(await getDoc(`players/${bob.uid}`)).toMatchObject({ isActive: false });
    expect((await getDoc(`holdings/${alice.uid}_${bob.uid}`)).shares).toBeGreaterThan(0);
    await expectCallError(call(alice, "unclaimStock", { stockId: bob.uid }), "FAILED_PRECONDITION");
    // Bob no longer plays; the stock still trades.
    await expectCallError(call(bob, "trade", { stockId: alice.uid, side: "buy", amount: 10 }), "PERMISSION_DENIED");
    await call(alice, "trade", { stockId: bob.uid, side: "buy", amount: 50 });

    // The close pays nobody a bonus on it.
    await call(alice, "runWeeklyClose", { expectedWeek: 1 });
    expect((await getDoc("weeklyReports/week-0001")).money.bonusesPaid).toBe(0);
    expect((await getDoc(`players/${bob.uid}`)).totalBonus).toBe(0);

    // Someone new takes it over (the stock's id is still Bob's old uid).
    const rob = await registerUser("Rob");
    await call(alice, "approvePlayer", { uid: rob.uid, claimStockId: bob.uid });
    expect(await getDoc(`stocks/${bob.uid}`)).toMatchObject({ ownerId: rob.uid });
    expect(await getDoc(`players/${rob.uid}`)).toMatchObject({ displayName: "Bob", isActive: true });
    await expectCallError(call(rob, "trade", { stockId: bob.uid, side: "buy", amount: 10 }), "PERMISSION_DENIED");
    const held = await getDoc(`holdings/${alice.uid}_${bob.uid}`);
    const stock = await getDoc(`stocks/${bob.uid}`);
    await call(alice, "runWeeklyClose", { expectedWeek: 2 });
    expect((await getDoc(`players/${rob.uid}`)).totalBonus).toBeCloseTo(bonusRate * held.shares * stock.price, 6);
  });

  it("delists an unclaimed stock by its id, paying holders out", async () => {
    const { res } = await listDee();
    await call(bob, "trade", { stockId: res.stockId, side: "buy", amount: 100 });
    const cash = (await getDoc(`players/${bob.uid}`)).cash;
    const held = await getDoc(`holdings/${bob.uid}_${res.stockId}`);
    const price = (await getDoc(`stocks/${res.stockId}`)).price;
    await expectCallError(call(bob, "delistPlayer", { stockId: res.stockId }), "PERMISSION_DENIED");
    const out = await call(alice, "delistPlayer", { stockId: res.stockId });
    expect(out.payouts).toHaveLength(1);
    expect(await getDoc(`stocks/${res.stockId}`)).toMatchObject({ listed: false, ownerId: null });
    expect((await getDoc(`players/${bob.uid}`)).cash).toBeCloseTo(cash + held.shares * price, 6);
    expect(await getDoc(`holdings/${bob.uid}_${res.stockId}`)).toBeNull();
    // A delisted stock can't be claimed.
    const dee = await registerUser("Dee");
    await expectCallError(call(alice, "approvePlayer", { uid: dee.uid, claimStockId: res.stockId }), "FAILED_PRECONDITION");
  });
});
