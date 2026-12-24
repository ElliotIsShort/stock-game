import { onCall, HttpsError } from "firebase-functions/v2/https";
import { mergeConfig, validateConfigPatch, type Holding, type Player, type Post, type Stock } from "@fsm/shared";
import { gameCall, gameCtx, asObject, auditEntry, auditRef, db, findStock, optString, readParty, readState, reqNumber, requireAdmin } from "./common";
import { removeFromParty } from "./bigScreen";
import { closeWeek } from "./weeklyClose";

/** Admin: edit config/global. Unknown keys and out-of-range values are rejected. */
export const updateConfig = gameCall(async (req) => {
  const { uid: adminId, serverId, R, data } = await gameCtx(req, { admin: true });
  const patch = asObject(data.patch);
  const errors = validateConfigPatch(patch);
  if (errors.length) throw new HttpsError("invalid-argument", errors.join("; "));
  const now = Date.now();
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(R.config());
    const before = mergeConfig(snap.data());
    const after = mergeConfig({ ...before, ...(patch as object) });
    tx.set(R.config(), after);
    const changed = Object.fromEntries(
      Object.keys(patch).map((k) => [k, { from: before[k as keyof typeof before], to: after[k as keyof typeof after] }]),
    );
    tx.set(auditRef(), auditEntry(adminId, "updateConfig", "config/global", { changed }, now, serverId));
    return after;
  });
});

/**
 * Admin: delist a player who wants out (§5). Holders are paid out at the
 * last price, the stock is removed from trading, and the account is deactivated.
 * Pass `stockId` instead of `uid` to delist an unclaimed stock (same payout;
 * there is no account to deactivate).
 */
export const delistPlayer = gameCall(async (req) => {
  const { uid: adminId, serverId, R, data } = await gameCtx(req, { admin: true });
  const uid = optString(data, "uid", 128);
  const stockIdArg = optString(data, "stockId", 128);
  if (!uid && !stockIdArg) throw new HttpsError("invalid-argument", "uid must be a non-empty string.");
  const now = Date.now();
  return db.runTransaction(async (tx) => {
    const { state } = await readState(tx, R, now);
    const party = await readParty(tx, R, now);
    const stock = await findStock(tx, R, { stockId: stockIdArg, uid });
    if (!stock) throw new HttpsError("not-found", stockIdArg ? "Stock not found." : "Player not found.");
    const stockId = stock.id;
    const ownerId = stock.ownerId;
    const [playerSnap, holdersSnap] = await Promise.all([
      ownerId ? tx.get(R.player(ownerId)) : null,
      tx.get(R.col("holdings").where("stockId", "==", stockId)),
    ]);
    if (ownerId && !playerSnap?.exists) throw new HttpsError("not-found", "Player not found.");
    if (!stock.listed) throw new HttpsError("failed-precondition", "Already delisted.");
    const holders = holdersSnap.docs.map((d) => d.data() as Holding);
    const holderSnaps = await Promise.all(holders.map((h) => tx.get(R.player(h.uid))));

    const payouts: { uid: string; shares: number; cash: number }[] = [];
    holderSnaps.forEach((s, i) => {
      const h = holders[i];
      const cash = h.shares * stock.price;
      if (s.exists) {
        tx.update(s.ref, { cash: (s.data() as Player).cash + cash });
        payouts.push({ uid: h.uid, shares: h.shares, cash });
      }
      tx.delete(R.holding(h.uid, stockId));
    });

    tx.update(R.stock(stockId), { listed: false, delistedAt: now });
    removeFromParty(tx, R, party, stockId);
    if (ownerId) tx.update(R.player(ownerId), { isActive: false });

    const postRef = R.col("posts").doc();
    const post: Post = {
      id: postRef.id,
      authorId: "system",
      authorName: "Market",
      taggedStockId: stockId,
      taggedName: stock.displayName,
      text: `${stock.displayName} has been delisted. ${payouts.length} holder(s) were paid out at £${stock.price.toFixed(2)} per share.`,
      linkedTradeId: null,
      linkedTradeSummary: null,
      reactions: {},
      reactionCount: 0,
      system: true,
      week: state.currentWeek,
      createdAt: now,
    };
    tx.set(postRef, post);
    tx.set(auditRef(), auditEntry(adminId, "delistPlayer", ownerId ?? stockId, { displayName: stock.displayName, stockId, unclaimed: !ownerId, price: stock.price, payouts }, now, serverId));
    return { payouts };
  });
});

/**
 * Admin button: close the week now. Closing before `closesAt` leaves the
 * scheduled time as it is (edit it with setCloseTime if needed).
 */
export const runWeeklyClose = gameCall({ timeoutSeconds: 300 }, async (req) => {
  const { uid: adminId, R, data } = await gameCtx(req, { admin: true });
  const expectedWeek = reqNumber(data, "expectedWeek");
  return closeWeek(R, { trigger: "admin", actorId: adminId, expectedWeek });
});

/**
 * Admin: the global kill switch. While on, every mutating callable, trigger
 * and scheduler tick refuses/skips (see `gameCall`). Deliberately plain
 * `onCall` so the admin can always turn it off again.
 */
export const setMaintenance = onCall(async (req) => {
  const adminId = await requireAdmin(req);
  const enabled = asObject(req.data).enabled;
  if (typeof enabled !== "boolean") throw new HttpsError("invalid-argument", "enabled must be true or false.");
  const now = Date.now();
  await db.doc("system/maintenance").set({ enabled, updatedAt: now, updatedBy: adminId });
  await auditRef().set(auditEntry(adminId, "setMaintenance", null, { enabled }, now));
  return { enabled };
});
