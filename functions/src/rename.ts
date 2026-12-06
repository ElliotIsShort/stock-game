import { HttpsError } from "firebase-functions/v2/https";
import { isUnclaimed, type Player, type Stock } from "@fsm/shared";
import { gameCall, gameCtx, auditEntry, auditRef, db, optString, reqString, type Refs } from "./common";
import { nameTaken } from "./approval";

/**
 * Admin: rename a player in one game. Updates the player and their stock there (not their account-wide registration),
 * and rewrites the denormalised name on their past trades and posts so the
 * feed is consistent. Friend-group scale (tens/hundreds of docs), so a batched
 * rewrite is fine. Pass `stockId` instead of `uid` to rename an unclaimed
 * stock (there is no player to rename).
 */
export const renamePlayer = gameCall({ timeoutSeconds: 120 }, async (req) => {
  const { uid: adminId, serverId, R, data } = await gameCtx(req, { admin: true });
  const uidArg = optString(data, "uid", 128);
  const stockIdArg = optString(data, "stockId", 128);
  if (!uidArg && !stockIdArg) throw new HttpsError("invalid-argument", "uid must be a non-empty string.");
  const displayName = reqString(data, "displayName", 30).replace(/\s+/g, " ");
  if (displayName.length < 2) throw new HttpsError("invalid-argument", "Name must be at least 2 characters.");
  const now = Date.now();

  const renamed = await db.runTransaction(async (tx) => {
    const [playersSnap, stocksSnap] = await Promise.all([tx.get(R.col("players")), tx.get(R.col("stocks"))]);
    const players = playersSnap.docs.map((d) => d.data() as Player);
    const stocks = stocksSnap.docs.map((d) => d.data() as Stock);
    // The stock named directly, or the one this player owns (if they still have one).
    const stock = stockIdArg ? stocks.find((s) => s.id === stockIdArg) : stocks.find((s) => s.ownerId === uidArg);
    if (stockIdArg && !stock) throw new HttpsError("not-found", "Stock not found.");
    const uid = uidArg ?? stock?.ownerId ?? null;
    const player = uid ? players.find((p) => p.uid === uid) : undefined;
    if (uid && !player) throw new HttpsError("not-found", "Player not found.");
    // Names are unique within one game only (players, and stocks nobody has claimed).
    if (nameTaken({ players, stocks }, displayName, { uid: uid ?? undefined, stockId: stock?.id })) throw new HttpsError("already-exists", "That name is taken.");

    const prev = player?.displayName ?? stock!.displayName;
    if (uid) tx.update(R.player(uid), { displayName });
    if (stock) tx.update(R.stock(stock.id), { displayName });
    tx.set(
      auditRef(),
      auditEntry(adminId, "renamePlayer", uid ?? stock!.id, { from: prev, to: displayName, ...(stock && isUnclaimed(stock) ? { unclaimed: true } : {}) }, now, serverId),
    );
    return { prev, uid, stockId: stock?.id ?? null };
  });

  // Rewrite denormalised names on past trades and posts, outside the transaction
  // (can exceed the 500-write transaction limit on a busy game).
  await rewriteName(R, renamed.uid, renamed.stockId, displayName);
  return { ok: true, from: renamed.prev, to: displayName };
});

async function rewriteName(R: Refs, uid: string | null, stockId: string | null, displayName: string): Promise<void> {
  const writer = db.bulkWriter();
  // "__none__" matches nothing: an unclaimed stock has no player, and a player may have no stock.
  const [tradesByTrader, tradesByStock, postsByAuthor, postsByTag] = await Promise.all([
    R.col("trades").where("traderId", "==", uid ?? "__none__").get(),
    R.col("trades").where("stockId", "==", stockId ?? "__none__").get(),
    R.col("posts").where("authorId", "==", uid ?? "__none__").get(),
    R.col("posts").where("taggedStockId", "==", stockId ?? "__none__").get(),
  ]);
  for (const d of tradesByTrader.docs) writer.update(d.ref, { traderName: displayName });
  for (const d of tradesByStock.docs) writer.update(d.ref, { stockName: displayName });
  for (const d of postsByAuthor.docs) writer.update(d.ref, { authorName: displayName });
  for (const d of postsByTag.docs) writer.update(d.ref, { taggedName: displayName });
  await writer.close();
}
