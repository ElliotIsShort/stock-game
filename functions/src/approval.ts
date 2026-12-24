import { HttpsError } from "firebase-functions/v2/https";
import {
  assignTickers,
  claimMessage,
  defaultTicker,
  isUnclaimed,
  listingMessage,
  listingPool,
  listingPrice,
  mean,
  netWorth,
  parseClaimCode,
  parsePartyCode,
  startingCash,
  type GameConfig,
  type Holding,
  type Player,
  type Post,
  type Registration,
  type Stock,
} from "@fsm/shared";
import {
  asObject,
  auditEntry,
  auditRef,
  db,
  gameCall,
  gameCtx,
  holdingsByUid,
  readConfig,
  readParty,
  readState,
  readWorld,
  refs,
  optString,
  reqString,
  requireAdmin,
  globalRefs,
  type Refs,
} from "./common";
import { FieldValue, type Transaction } from "firebase-admin/firestore";
import { addToParty, announceIpoRequest, readIpoAudience } from "./bigScreen";
import { backfillTickers } from "./ticker";
import { enqueueDiscord } from "./discord";

/**
 * §4.3 step 1: a signed-in user asks to join. No funds until an admin approves.
 * Registration is global (one per account); display-name uniqueness is checked
 * later, at approval, inside the chosen server.
 */
export const register = gameCall(async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  const uid = req.auth.uid;
  const displayName = reqString(asObject(req.data), "displayName", 30).replace(/\s+/g, " ");
  if (displayName.length < 2) throw new HttpsError("invalid-argument", "Name must be at least 2 characters.");
  // An invite link's code names an unclaimed stock. It is only a hint for the admin, so a
  // bad or stale code is dropped quietly (and never reveals whether a stock exists).
  const claim = await validClaim(optString(asObject(req.data), "claim", 200));
  // Likewise the TV's QR code: a sign-up from a party that's on gets announced there.
  const party = parsePartyCode(optString(asObject(req.data), "party", 200));
  const now = Date.now();
  await db.runTransaction(async (tx) => {
    const regSnap = await tx.get(globalRefs.registration(uid));
    const current = regSnap.data() as Registration | undefined;
    if (current?.status === "pending") throw new HttpsError("already-exists", "Your registration is already pending.");
    if (current?.status === "approved") throw new HttpsError("already-exists", "You're already approved.");
    const audience = await readIpoAudience(tx, party, now);
    const reg: Registration = {
      uid,
      displayName,
      email: req.auth!.token.email ?? null,
      status: "pending",
      createdAt: now,
      ...(claim ? { claim } : {}),
    };
    tx.set(globalRefs.registration(uid), reg);
    if (audience) announceIpoRequest(tx, audience, displayName, now);
  });
  return { ok: true };
});

/** The unclaimed, listed stock an invite code points at, or null. */
async function validClaim(code: string | null): Promise<{ serverId: string; stockId: string } | null> {
  const target = parseClaimCode(code);
  if (!target) return null;
  const snap = await refs(target.serverId).stock(target.stockId).get();
  const stock = snap.data();
  return stock && stock.listed && isUnclaimed(stock) ? target : null;
}

/**
 * Listing price and pool for a new stock in this server: the median of the
 * listed prices (base price for the first stocks), and a pool sized from the
 * average net worth of active, non-idle players, plus `newcomerCash` when the
 * stock comes with a new player.
 */
export function sizeListing(world: { players: Player[]; stocks: Stock[]; holdings: Holding[] }, cfg: GameConfig, newcomerCash?: number) {
  const listed = world.stocks.filter((s) => s.listed);
  const price = listingPrice(listed.map((s) => s.price), cfg.baseStockPrice);
  const avgNetWorth = averageNetWorth(world, cfg, newcomerCash);
  return { price, avgNetWorth, pool: listingPool(avgNetWorth, price, cfg.targetTradeSize, cfg.targetImpact) };
}

function averageNetWorth(world: { players: Player[]; stocks: Stock[]; holdings: Holding[] }, cfg: GameConfig, newcomerCash?: number): number {
  const priceMap = new Map(world.stocks.filter((s) => s.listed).map((s) => [s.id, s.price]));
  const byUid = holdingsByUid(world.holdings);
  const worths = world.players
    .filter((p) => p.isActive && !p.isIdle)
    .map((p) => netWorth(p.cash, byUid.get(p.uid) ?? [], (id) => priceMap.get(id)));
  if (newcomerCash !== undefined) worths.push(newcomerCash);
  return mean(worths) ?? cfg.baseStartingCash;
}

/** A name is taken if a player has it, or a stock nobody has claimed trades under it. */
export function nameTaken(world: { players: Player[]; stocks: Stock[] }, displayName: string, except?: { uid?: string; stockId?: string }): "player" | "unclaimed" | null {
  const lower = displayName.toLowerCase();
  if (world.players.some((p) => p.uid !== except?.uid && p.displayName.toLowerCase() === lower)) return "player";
  if (world.stocks.some((s) => isUnclaimed(s) && s.id !== except?.stockId && s.displayName.toLowerCase() === lower)) return "unclaimed";
  return null;
}

/**
 * Put a user into a server as a new player, inside the caller's transaction:
 * the Player (catch-up `startingCash` from THIS server's week), a listed Stock
 * at this server's listing price with a pool sized from this server's average
 * net worth, a default ticker unique within the server, a system post and a
 * Discord listing message in this server, `users.serverIds`, and an audit
 * entry. Shared by `approvePlayer` and `addPlayerToServer`.
 *
 * Names and tickers only have to be unique within the server.
 *
 * With `claimStockId` no stock is created: the player takes over that
 * unclaimed stock as it stands (price, pool, history, holders, ticker, photo)
 * and plays under ITS name. Everything else is the same as for any newcomer:
 * the usual starting cash, and no back-pay of CEO bonus for the time it was
 * unclaimed.
 */
async function placePlayer(
  tx: Transaction,
  R: Refs,
  a: { uid: string; displayName: string; adminId: string; action: string; now: number; claimStockId?: string | null },
) {
  const { uid, adminId, now } = a;
  const existing = await tx.get(R.player(uid));
  if (existing.exists) throw new HttpsError("already-exists", "Player already exists in that server.");
  const cfg = await readConfig(tx, R);
  const { state, exists: stateExists } = await readState(tx, R, now);
  const party = await readParty(tx, R, now);
  const world = await readWorld(tx, R);
  const claimed = a.claimStockId ? world.stocks.find((s) => s.id === a.claimStockId) : undefined;
  if (a.claimStockId) {
    if (!claimed) throw new HttpsError("not-found", "That stock doesn't exist in that server.");
    if (!isUnclaimed(claimed)) throw new HttpsError("failed-precondition", `${claimed.displayName} already belongs to a player.`);
    if (!claimed.listed) throw new HttpsError("failed-precondition", `${claimed.displayName} is delisted.`);
  }
  // A claimed stock keeps its name, and the player takes it.
  const displayName = claimed ? claimed.displayName : a.displayName;
  // A stock made unclaimed still shares its name with the deactivated player who left it,
  // so for a claim only players still in the game can hold the name.
  const rivals = claimed ? { ...world, players: world.players.filter((p) => p.isActive) } : world;
  const taken = nameTaken(rivals, displayName, { stockId: claimed?.id });
  if (taken === "player") throw new HttpsError("already-exists", `The name "${displayName}" is already used in that server.`);
  if (taken === "unclaimed") {
    throw new HttpsError("already-exists", `"${displayName}" is already listed as an unclaimed stock in that server. Tie them to it instead, or rename one of them.`);
  }
  const cash = startingCash(state.currentWeek, cfg);
  const tickers = assignTickers(world.stocks);
  // Average net worth of active, non-idle players in this server, including the newcomer.
  const sized = sizeListing(world, cfg, cash);
  const avgNetWorth = sized.avgNetWorth;
  // A claimed stock carries on at its own price and pool; a new one lists at the median with a fresh pool.
  const price = claimed ? claimed.price : sized.price;
  const pool = claimed ? { poolCash: claimed.poolCash, poolShares: claimed.poolShares } : sized.pool;
  // A default ticker from their name, unique in this server; they can change it from their stock page.
  const ticker = claimed ? tickers.get(claimed.id)! : defaultTicker(displayName, new Set(tickers.values()));
  const stockId = claimed ? claimed.id : uid;
  const player: Player = {
    uid,
    displayName,
    cash,
    joinWeek: state.currentWeek,
    isActive: true,
    isIdle: false,
    lastActiveAt: now,
    createdAt: now,
    startingCash: cash,
    totalAllowances: 0,
    totalBonus: 0,
    netWorthWeekStart: cash,
  };
  const stock: Stock = {
    id: uid,
    ownerId: uid,
    displayName,
    price,
    poolCash: pool.poolCash,
    poolShares: pool.poolShares,
    k: pool.poolCash * pool.poolShares,
    listed: true,
    listPrice: price,
    listedAt: now,
    listedWeek: state.currentWeek,
    weekOpenPrice: price,
    weekHigh: price,
    weekLow: price,
    weekTradeCount: 0,
    ticker,
  };
  tx.set(R.player(uid), player);
  if (claimed) {
    // Theirs from now on: the ticker cooldown starts clean so they can pick their own straight away.
    tx.update(R.stock(claimed.id), { ownerId: uid, ticker, tickerChangedAt: FieldValue.delete() });
  } else {
    tx.set(R.stock(uid), stock);
    addToParty(tx, R, party, uid, price);
  }
  backfillTickers(tx, R, world.stocks.filter((s) => s.id !== claimed?.id), tickers);
  // Lookup cache for the client (membership itself is the player doc above).
  tx.set(globalRefs.user(uid), { serverIds: FieldValue.arrayUnion(R.serverId) }, { merge: true });
  // Average net worth also sets Discord's "big trade" threshold until the next close refreshes it.
  if (!stateExists) tx.set(R.state(), { ...state, avgNetWorth });
  else tx.update(R.state(), { avgNetWorth });
  enqueueDiscord(tx, R, "high", claimed ? "claim" : "listing", (claimed ? claimMessage : listingMessage)(uid, displayName, ticker, price), now);
  const postRef = R.col("posts").doc();
  const post: Post = {
    id: postRef.id,
    authorId: "system",
    authorName: "Market",
    taggedStockId: stockId,
    taggedName: displayName,
    text: claimed
      ? `${displayName} has joined the market and taken over $${ticker}, trading at £${price.toFixed(2)}.`
      : `${displayName} has listed as $${ticker} at £${price.toFixed(2)}.`,
    linkedTradeId: null,
    linkedTradeSummary: null,
    reactions: {},
    reactionCount: 0,
    system: true,
    week: state.currentWeek,
    createdAt: now,
  };
  tx.set(postRef, post);
  tx.set(
    auditRef(),
    auditEntry(
      adminId,
      a.action,
      uid,
      { displayName, startingCash: cash, listingPrice: price, poolCash: pool.poolCash, ticker, ...(claimed ? { claimedStockId: claimed.id, registeredName: a.displayName } : {}) },
      now,
      R.serverId,
    ),
  );
  return { uid, stockId, displayName, claimed: Boolean(claimed), startingCash: cash, listingPrice: price, poolCash: pool.poolCash, poolShares: pool.poolShares };
}

/**
 * §4.3: the admin approves a pending registration AND chooses the server the
 * player is placed in. Atomically creates the player (with startingCash) and
 * their listed stock with a pool sized per §2.1 in that server.
 */
export const approvePlayer = gameCall(async (req) => {
  const { uid: adminId, R, data } = await gameCtx(req, { admin: true });
  const uid = reqString(data, "uid", 128);
  const claimStockId = optString(data, "claimStockId", 128);
  const now = Date.now();
  return db.runTransaction(async (tx) => {
    const regSnap = await tx.get(globalRefs.registration(uid));
    if (!regSnap.exists) throw new HttpsError("not-found", "No registration for that user.");
    const reg = regSnap.data() as Registration;
    if (reg.status !== "pending") throw new HttpsError("failed-precondition", `Registration is ${reg.status}.`);
    const placed = await placePlayer(tx, R, { uid, displayName: reg.displayName, adminId, action: "approvePlayer", now, claimStockId });
    // The invite hint has done its job.
    tx.update(globalRefs.registration(uid), { status: "approved", decidedAt: now, decidedBy: adminId, claim: FieldValue.delete() });
    return placed;
  });
});

/**
 * Admin: add an already-approved user to another server (this is how the
 * owner joins server 2). They get a separate player, cash, stock and ticker
 * there; `displayName` defaults to their registered name and may differ per
 * server.
 */
export const addPlayerToServer = gameCall(async (req) => {
  const { uid: adminId, R, data } = await gameCtx(req, { admin: true });
  const uid = reqString(data, "uid", 128);
  const nameArg = optString(data, "displayName", 30);
  const claimStockId = optString(data, "claimStockId", 128);
  const now = Date.now();
  return db.runTransaction(async (tx) => {
    const regSnap = await tx.get(globalRefs.registration(uid));
    if (!regSnap.exists) throw new HttpsError("not-found", "No registration for that user.");
    const reg = regSnap.data() as Registration;
    if (reg.status !== "approved") throw new HttpsError("failed-precondition", "Only an already-approved user can be added to another server. Approve pending sign-ups from the approvals list.");
    const displayName = (nameArg ?? reg.displayName).replace(/\s+/g, " ");
    if (displayName.length < 2) throw new HttpsError("invalid-argument", "Name must be at least 2 characters.");
    return placePlayer(tx, R, { uid, displayName, adminId, action: "addPlayerToServer", now, claimStockId });
  });
});

export const rejectPlayer = gameCall(async (req) => {
  const adminId = await requireAdmin(req);
  const uid = reqString(asObject(req.data), "uid", 128);
  const now = Date.now();
  await db.runTransaction(async (tx) => {
    const regSnap = await tx.get(globalRefs.registration(uid));
    if (!regSnap.exists) throw new HttpsError("not-found", "No registration for that user.");
    if ((regSnap.data() as Registration).status !== "pending") throw new HttpsError("failed-precondition", "Registration is not pending.");
    tx.update(globalRefs.registration(uid), { status: "rejected", decidedAt: now, decidedBy: adminId });
    tx.set(auditRef(), auditEntry(adminId, "rejectPlayer", uid, {}, now));
  });
  return { ok: true };
});
