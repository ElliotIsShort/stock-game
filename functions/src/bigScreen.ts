import { HttpsError } from "firebase-functions/v2/https";
import { logger } from "firebase-functions";
import { FieldValue, type Transaction } from "firebase-admin/firestore";
import {
  QUICK_AMOUNT,
  SHARE_EPSILON,
  bigScreenRecapMessage,
  bigScreenRecapText,
  BIG_SCREEN_BOUNDS,
  defaultShownStocks,
  effectiveClosesAt,
  ipoRequestMessage,
  liveSession,
  pastParties,
  planQuickTrade,
  recapBigScreen,
  shortRoom,
  validateBigScreenPatch,
  validateTimeoutHours,
  type AppNotification,
  type BigScreenEndReason,
  type BigScreenRecap,
  type BigScreenSession,
  type Holding,
  type Player,
  type Post,
  type QuickDirection,
  type QuickTradeResult,
  type Stock,
  type Trade,
} from "@fsm/shared";
import { auditEntry, auditRef, db, gameCall, gameCtx, globalRefs, readConfig, readParty, readState, refs, reqNumber, reqString, type Refs } from "./common";
import { enqueueDiscord } from "./discord";
import { withHoldingStats } from "./marketEvents";
import { readOpenShorts, readShortBook, settleCover, settleOpenShort } from "./shorts";
import { settleSpot, type TradeCtx } from "./trading";

/**
 * Big Screen Mode ("party mode", docs/BIG_SCREEN_MODE.md). One session doc per
 * game, `meta/bigScreen`. While it's on: no trading fees, routine Discord posts
 * are muted, and `quickTrade` works. Everything else about trading is unchanged:
 * real cash, normal pool depth, normal short rules.
 */

/** Too close to the weekly close to be worth starting. */
const MIN_PARTY_MS = 5 * 60_000;

function partyPost(tx: Transaction, R: Refs, party: NonNullable<Post["party"]>, text: string, week: number, now: number): void {
  const ref = R.col("posts").doc();
  const post: Post = {
    id: ref.id,
    authorId: "system",
    authorName: "Market",
    taggedStockId: null,
    taggedName: null,
    text,
    linkedTradeId: null,
    linkedTradeSummary: null,
    reactions: {},
    reactionCount: 0,
    system: true,
    week,
    createdAt: now,
    party,
  };
  tx.set(ref, post);
}

const listedStocks = async (tx: Transaction, R: Refs): Promise<Stock[]> =>
  (await tx.get(R.col("stocks"))).docs.map((d) => d.data() as Stock).filter((s) => s.listed);

/**
 * Admin: start a party. Everything is optional: shown stocks default to all of
 * them (the busiest 12 if there are more). It ends after `timeoutHours`, or at
 * the weekly close if that comes first.
 */
export const startBigScreen = gameCall(async (req) => {
  const { uid: adminId, serverId, R, data } = await gameCtx(req, { admin: true });
  const timeout = validateTimeoutHours(data.timeoutHours);
  if (!timeout.ok) throw new HttpsError("invalid-argument", timeout.error);
  const now = Date.now();
  return db.runTransaction(async (tx) => {
    const { state } = await readState(tx, R, now);
    const current = (await tx.get(R.bigScreen())).data();
    if (current?.active) throw new HttpsError("failed-precondition", "A party is already on. End it first.");
    const stocks = await listedStocks(tx, R);
    if (!stocks.length) throw new HttpsError("failed-precondition", "There are no stocks to show yet.");
    const patch = validateBigScreenPatch(data, stocks.map((s) => s.id));
    if (!patch.ok) throw new HttpsError("invalid-argument", patch.error);
    const closesAt = effectiveClosesAt(state, now);
    if (closesAt - now < MIN_PARTY_MS) throw new HttpsError("failed-precondition", "The week is about to close. Start after it, or move the close time.");

    const session: BigScreenSession = {
      active: true,
      sessionId: R.col("trades").doc().id,
      startedAt: now,
      startedBy: adminId,
      endsAt: Math.min(now + timeout.value * 3_600_000, closesAt),
      shownStockIds: patch.value.shownStockIds ?? defaultShownStocks(stocks),
      windowMinutes: patch.value.windowMinutes ?? BIG_SCREEN_BOUNDS.windowMinutes.default,
      cooldownSeconds: patch.value.cooldownSeconds ?? BIG_SCREEN_BOUNDS.cooldownSeconds.default,
      startPrices: Object.fromEntries(stocks.map((s) => [s.id, s.price])),
      past: pastParties(current),
    };
    tx.set(R.bigScreen(), session);
    tx.update(R.server(), { bigScreenEndsAt: session.endsAt });
    const { sessionId, endsAt, shownStockIds, windowMinutes, cooldownSeconds } = session;
    tx.set(auditRef(), auditEntry(adminId, "startBigScreen", sessionId, { endsAt, shownStockIds, windowMinutes, cooldownSeconds }, now, serverId));
    return session;
  });
});

/** Admin: change the shown stocks, graph window or cooldown while the party is on. */
export const updateBigScreen = gameCall(async (req) => {
  const { uid: adminId, serverId, R, data } = await gameCtx(req, { admin: true });
  const now = Date.now();
  return db.runTransaction(async (tx) => {
    const session = await readParty(tx, R, now);
    if (!session) throw new HttpsError("failed-precondition", "No party is on.");
    const patch = validateBigScreenPatch(data, (await listedStocks(tx, R)).map((s) => s.id));
    if (!patch.ok) throw new HttpsError("invalid-argument", patch.error);
    const keys = Object.keys(patch.value) as (keyof typeof patch.value)[];
    if (!keys.length) throw new HttpsError("invalid-argument", "Nothing to change.");
    tx.update(R.bigScreen(), patch.value);
    const changed = Object.fromEntries(keys.map((k) => [k, { from: session[k], to: patch.value[k] }]));
    tx.set(auditRef(), auditEntry(adminId, "updateBigScreen", session.sessionId, { changed }, now, serverId));
    return { ...session, ...patch.value };
  });
});

/** Admin: end the party now. */
export const endBigScreen = gameCall({ timeoutSeconds: 300 }, async (req) => {
  const { uid: adminId, R } = await gameCtx(req, { admin: true });
  const res = await endParty(R, "admin", adminId);
  if (!res) throw new HttpsError("failed-precondition", "No party is on.");
  return res;
});

/**
 * End a game's session, if it has one: fees and Discord go back to normal, and
 * the recap goes on the session doc (the TV's final screen), the feed and
 * Discord. One transaction, so no trade can slip between the end and its recap.
 * With `overdueAt`, only a session that has run out by then. Null if there was
 * nothing to end.
 */
export async function endParty(R: Refs, reason: BigScreenEndReason, actorId: string | null, overdueAt?: number): Promise<{ sessionId: string; recap: BigScreenRecap } | null> {
  return db.runTransaction(async (tx) => {
    const now = Date.now();
    const session = (await tx.get(R.bigScreen())).data();
    if (!session?.active || (overdueAt !== undefined && session.endsAt > overdueAt)) return null;
    const { state } = await readState(tx, R, now);
    const stocks = await listedStocks(tx, R);
    const trades = (await tx.get(R.col("trades").where("bigScreenSessionId", "==", session.sessionId))).docs.map((d) => d.data() as Trade);
    const recap = recapBigScreen(trades, session.startPrices, stocks, session.shownStockIds);

    tx.update(R.bigScreen(), { active: false, endedAt: now, endReason: reason, recap });
    tx.update(R.server(), { bigScreenEndsAt: FieldValue.delete() });
    const text = bigScreenRecapText(recap);
    partyPost(tx, R, { sessionId: session.sessionId, event: "recap" }, `🎉 ${text}`, state.currentWeek, now);
    enqueueDiscord(tx, R, "high", "bigScreenRecap", bigScreenRecapMessage(text, recap.stocks), now);
    tx.set(
      auditRef(),
      auditEntry(actorId ?? "scheduler", "endBigScreen", session.sessionId, { reason, startedAt: session.startedAt, trades: recap.totalTrades, volume: recap.totalVolume }, now, R.serverId),
    );
    return { sessionId: session.sessionId, recap };
  });
}

/** The safety timeout, for every game: one query a minute, empty unless a party has run out. */
export async function endOverdueParties(now: number): Promise<string[]> {
  const due = await globalRefs.servers().where("bigScreenEndsAt", "<=", now).get();
  const ended: string[] = [];
  for (const server of due.docs) {
    try {
      if (await endParty(refs(server.id), "timeout", null, now)) ended.push(server.id);
    } catch (err) {
      logger.error("Ending a Big Screen session failed", { serverId: server.id, err });
    }
  }
  return ended;
}

/**
 * A stock listed mid-party counts from its listing price. Read with
 * `readParty` before the caller's writes.
 */
export function addToParty(tx: Transaction, R: Refs, party: BigScreenSession | null, stockId: string, price: number): void {
  if (party) tx.update(R.bigScreen(), { startPrices: { ...party.startPrices, [stockId]: price } });
}

/** Take a delisted stock off the TV. */
export function removeFromParty(tx: Transaction, R: Refs, party: BigScreenSession | null, stockId: string): void {
  if (party?.shownStockIds.includes(stockId)) tx.update(R.bigScreen(), { shownStockIds: party.shownStockIds.filter((id) => id !== stockId) });
}

// ---------- Sign-ups at the party ----------

export interface IpoAudience {
  R: Refs;
  sessionId: string;
  week: number;
  /** Admins who play in this game. */
  admins: string[];
}

/**
 * The party a sign-up came from (the TV's QR code carries it), or null if the
 * code is missing, wrong or stale. Reads only: call it before the writes.
 */
export async function readIpoAudience(tx: Transaction, code: { serverId: string; sessionId: string } | null, now: number): Promise<IpoAudience | null> {
  if (!code) return null;
  const R = refs(code.serverId);
  const session = liveSession((await tx.get(R.bigScreen())).data(), now);
  if (!session || session.sessionId !== code.sessionId) return null;
  const { state } = await readState(tx, R, now);
  const adminIds = (await tx.get(db.collection("admins"))).docs.map((d) => d.id);
  const players = adminIds.length ? await tx.getAll(...adminIds.map((id) => R.player(id))) : [];
  return { R, sessionId: session.sessionId, week: state.currentWeek, admins: players.filter((p) => p.exists).map((p) => p.id) };
}

/** "Joe Bloggs has requested an IPO": in the party's feed, and to its admins by bell and Discord. */
export function announceIpoRequest(tx: Transaction, { R, sessionId, week, admins }: IpoAudience, displayName: string, now: number): void {
  partyPost(tx, R, { sessionId, event: "ipo" }, `📈 ${displayName} has requested an IPO`, week, now);
  for (const uid of admins) {
    const ref = R.col("notifications").doc();
    const note: AppNotification = { id: ref.id, uid, kind: "registration", title: `📈 ${displayName} has requested an IPO`, body: "Approve or reject them on the Admin page.", stockId: null, link: "/admin/", createdAt: now, read: false };
    tx.set(ref, note);
  }
  if (admins.length) enqueueDiscord(tx, R, "high", "ipoRequest", ipoRequestMessage(admins, displayName), now);
}

// ---------- Quick Trade ----------

/**
 * One tap on a phone: 😀 `up` or 😡 `down`, for a fixed £ amount. What it does
 * depends on what you hold (`planQuickTrade`): up buys back a short or buys,
 * down sells or shorts.
 */
export const quickTrade = gameCall(async (req) => {
  const { uid, R, data } = await gameCtx(req);
  const stockId = reqString(data, "stockId", 128);
  const direction = data.direction as QuickDirection;
  if (direction !== "up" && direction !== "down") throw new HttpsError("invalid-argument", "direction must be up or down.");
  const amount = reqNumber(data, "amount");
  if (amount < QUICK_AMOUNT.min || amount > QUICK_AMOUNT.max) {
    throw new HttpsError("invalid-argument", `The amount must be between £${QUICK_AMOUNT.min} and £${QUICK_AMOUNT.max.toLocaleString("en-GB")}.`);
  }
  if (stockId === uid) throw new HttpsError("permission-denied", "You can't trade your own stock.");

  return db.runTransaction(async (tx) => {
    // Taken inside the transaction, so a retry after another tap sees the time move on.
    const now = Date.now();
    const cfg = await readConfig(tx, R);
    const party = await readParty(tx, R, now);
    if (!party) throw new HttpsError("failed-precondition", "The party's over, so Quick Trade is off.", { reason: "noParty" });
    const { state, exists: stateExists } = await readState(tx, R, now);
    const [playerSnap, stockSnap, holdingSnap] = await Promise.all([tx.get(R.player(uid)), tx.get(R.stock(stockId)), tx.get(R.holding(uid, stockId))]);
    if (!playerSnap.exists) throw new HttpsError("permission-denied", "You're not an approved player.");
    const player = playerSnap.data() as Player;
    if (!player.isActive) throw new HttpsError("permission-denied", "Your account is deactivated.");
    if (!stockSnap.exists) throw new HttpsError("not-found", "Stock not found.");
    const stock = stockSnap.data() as Stock;
    if (!stock.listed) throw new HttpsError("failed-precondition", "That stock is delisted.");
    if (stock.ownerId === uid) throw new HttpsError("permission-denied", "You can't trade your own stock.");
    const retryInMs = (player.lastQuickTradeAt ?? 0) + party.cooldownSeconds * 1000 - now;
    if (retryInMs > 0) throw new HttpsError("failed-precondition", `Too fast! Try again in ${Math.ceil(retryInMs / 1000)}s.`, { reason: "cooldown", retryInMs });

    const holding = await withHoldingStats(tx, R, holdingSnap.exists ? (holdingSnap.data() as Holding) : null);
    const openShorts = await readOpenShorts(tx, R, uid);
    const mine = openShorts.filter((s) => s.stockId === stockId);
    const heldShares = holding?.shares ?? 0;
    // The short limit needs more reads, so look it up only when a short is what this tap would do.
    let room = 0;
    if (direction === "down" && heldShares <= SHARE_EPSILON) {
      const book = await readShortBook(tx, R, player, openShorts, stock);
      room = shortRoom(book.capital, book.exposure, cfg.maxShortExposurePct);
    }
    const plan = planQuickTrade({
      direction,
      amount,
      cash: player.cash,
      pool: stock,
      heldShares,
      shortShares: mine.reduce((a, s) => a + s.shares, 0),
      shortRoom: room,
    });
    const c: TradeCtx = { tx, R, cfg, state, stateExists, party, player, stock, now, postText: null, quick: true };
    let trade: Trade;
    switch (plan.kind) {
      case "refused":
        throw new HttpsError("failed-precondition", plan.message, { reason: plan.reason });
      case "buy":
        trade = settleSpot(c, "buy", plan.cash, holding);
        break;
      case "sell":
        trade = settleSpot(c, "sell", plan.shares, holding);
        break;
      case "openShort":
        // Add to the short they already have on this stock, if any.
        trade = settleOpenShort(c, plan.shares, mine.sort((a, b) => b.openedAt - a.openedAt)[0] ?? null).trade;
        break;
      case "closeShort":
        trade = settleCover(c, mine, plan.shares);
        break;
    }
    const result: QuickTradeResult = { tradeId: trade.id, kind: plan.kind, shares: trade.shares, cash: trade.cashAmount, priceAfter: trade.priceAfter };
    return result;
  });
});
