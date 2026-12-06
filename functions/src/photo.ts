import { HttpsError } from "firebase-functions/v2/https";
import { isUnclaimed, parsePhotoDataUrl, type Player, type StockPhoto } from "@fsm/shared";
import { gameCall, gameCtx, auditEntry, auditRef, db, findStock, optString } from "./common";

/**
 * Set or remove your own stock's photo. Pass `photo: null` to remove.
 * Admins may also remove (never set) someone else's photo, as a moderation
 * safety valve; that is audit-logged. An UNCLAIMED stock has no owner to pick
 * one, so there the admin may set it too.
 *
 * Target with `stockId`, or `uid` (the uid of the player who owns the stock);
 * the photo is stored under the stock's id.
 */
export const setStockPhoto = gameCall(async (req) => {
  const { uid, serverId, R, admin, data } = await gameCtx(req, { allowAdmin: true });
  const stockIdArg = optString(data, "stockId", 128);
  const uidArg = optString(data, "uid", 128);
  const photo = data.photo ?? null;
  const now = Date.now();

  let dataUrl: string | null = null;
  if (photo !== null) {
    const parsed = parsePhotoDataUrl(photo);
    if (!parsed.ok) throw new HttpsError("invalid-argument", parsed.error);
    dataUrl = photo as string;
  }

  await db.runTransaction(async (tx) => {
    // A stock id, or the stock of the named player (default: the caller).
    const stock = (stockIdArg ? await findStock(tx, R, { stockId: stockIdArg }) : null) ?? (await findStock(tx, R, { uid: uidArg ?? stockIdArg ?? uid }));
    const forSomeoneElse = stock ? stock.ownerId !== uid : (stockIdArg ?? uidArg ?? uid) !== uid;
    if (forSomeoneElse) {
      if (!admin) throw new HttpsError("permission-denied", "You can only change your own photo.");
      if (!stock) throw new HttpsError("not-found", "Player not found.");
      if (photo !== null && !isUnclaimed(stock)) throw new HttpsError("invalid-argument", "Admins can only remove other players' photos.");
    } else {
      const playerSnap = await tx.get(R.player(uid));
      if (!playerSnap.exists || !stock) throw new HttpsError("not-found", "You're not an approved player.");
      if (!(playerSnap.data() as Player).isActive) throw new HttpsError("permission-denied", "Your account is delisted.");
    }
    if (dataUrl) {
      const doc: StockPhoto = { uid: stock.id, dataUrl, updatedAt: now };
      tx.set(R.photo(stock.id), doc);
    } else {
      tx.delete(R.photo(stock.id));
    }
    if (forSomeoneElse) {
      tx.set(auditRef(), auditEntry(uid, dataUrl ? "setPhoto" : "removePhoto", stock.ownerId ?? stock.id, { stockId: stock.id, ...(isUnclaimed(stock) ? { unclaimed: true } : {}) }, now, serverId));
    }
  });
  return { ok: true, hasPhoto: dataUrl !== null };
});
