import { HttpsError } from "firebase-functions/v2/https";
import { FieldValue } from "firebase-admin/firestore";
import {
  assignTickers,
  defaultTicker,
  isUnclaimed,
  listingMessage,
  parsePhotoDataUrl,
  validateTicker,
  type Post,
  type Stock,
  type StockPhoto,
} from "@fsm/shared";
import { auditEntry, auditRef, db, findStock, gameCall, gameCtx, optString, readConfig, readParty, readState, readWorld, reqString } from "./common";
import { nameTaken, sizeListing } from "./approval";
import { addToParty } from "./bigScreen";
import { backfillTickers } from "./ticker";
import { enqueueDiscord } from "./discord";

function systemPost(id: string, stock: { id: string; displayName: string }, text: string, week: number, now: number): Post {
  return {
    id,
    authorId: "system",
    authorName: "Market",
    taggedStockId: stock.id,
    taggedName: stock.displayName,
    text,
    linkedTradeId: null,
    linkedTradeSummary: null,
    reactions: {},
    reactionCount: 0,
    system: true,
    week,
    createdAt: now,
  };
}

/**
 * Admin: list a stock for someone who has no account (yet). It trades like
 * any other stock (buy, sell, short, alerts, posts) at the usual listing price
 * and pool depth, but has no owner: no CEO bonus is paid on it and it can't
 * win awards. The admin picks its name, and optionally its ticker and photo.
 * If the person signs up, approve them with `claimStockId` to hand it over.
 */
export const listUnclaimedStock = gameCall(async (req) => {
  const { uid: adminId, serverId, R, data } = await gameCtx(req, { admin: true });
  const displayName = reqString(data, "displayName", 30).replace(/\s+/g, " ");
  if (displayName.length < 2) throw new HttpsError("invalid-argument", "Name must be at least 2 characters.");
  let wantedTicker: string | null = null;
  if (optString(data, "ticker", 10)) {
    const parsed = validateTicker(data.ticker);
    if (!parsed.ok) throw new HttpsError("invalid-argument", parsed.error);
    wantedTicker = parsed.ticker;
  }
  const photo = data.photo ?? null;
  if (photo !== null) {
    const parsed = parsePhotoDataUrl(photo);
    if (!parsed.ok) throw new HttpsError("invalid-argument", parsed.error);
  }
  const now = Date.now();

  return db.runTransaction(async (tx) => {
    const cfg = await readConfig(tx, R);
    const { state, exists: stateExists } = await readState(tx, R, now);
    const party = await readParty(tx, R, now);
    const world = await readWorld(tx, R);
    if (nameTaken(world, displayName)) throw new HttpsError("already-exists", `The name "${displayName}" is already used.`);
    const tickers = assignTickers(world.stocks);
    const used = new Set(tickers.values());
    if (wantedTicker && used.has(wantedTicker)) throw new HttpsError("already-exists", `$${wantedTicker} is taken.`);
    const ticker = wantedTicker ?? defaultTicker(displayName, used);
    // No newcomer cash: nobody joins with this stock.
    const { price, pool } = sizeListing(world, cfg);

    const ref = R.col("stocks").doc();
    const stock: Stock = {
      id: ref.id,
      ownerId: null,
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
    tx.set(ref, stock);
    addToParty(tx, R, party, ref.id, price);
    if (photo !== null) {
      const doc: StockPhoto = { uid: ref.id, dataUrl: photo as string, updatedAt: now };
      tx.set(R.photo(ref.id), doc);
    }
    backfillTickers(tx, R, world.stocks, tickers);
    if (!stateExists) tx.set(R.state(), state);
    enqueueDiscord(tx, R, "high", "listing", listingMessage(null, displayName, ticker, price), now);
    const postRef = R.col("posts").doc();
    tx.set(postRef, systemPost(postRef.id, stock, `${displayName} has listed as $${ticker} at £${price.toFixed(2)}.`, state.currentWeek, now));
    tx.set(
      auditRef(),
      auditEntry(adminId, "listUnclaimedStock", ref.id, { displayName, ticker, listingPrice: price, poolCash: pool.poolCash, photo: photo !== null }, now, serverId),
    );
    return { stockId: ref.id, displayName, ticker, listingPrice: price };
  });
});

/**
 * Admin: detach a stock from its player (someone who has left, or a wrong
 * link). The stock stays listed and keeps trading as an unclaimed stock; the
 * player is deactivated, exactly as a delisted player is, and keeps whatever
 * cash and holdings they had. Never automatic: only this call does it.
 */
export const unclaimStock = gameCall(async (req) => {
  const { uid: adminId, serverId, R, data } = await gameCtx(req, { admin: true });
  const stockId = optString(data, "stockId", 128);
  const uid = optString(data, "uid", 128);
  if (!stockId && !uid) throw new HttpsError("invalid-argument", "stockId or uid is required.");
  const now = Date.now();
  return db.runTransaction(async (tx) => {
    const { state } = await readState(tx, R, now);
    const stock = await findStock(tx, R, { stockId, uid });
    if (!stock) throw new HttpsError("not-found", "Stock not found.");
    if (isUnclaimed(stock)) throw new HttpsError("failed-precondition", `${stock.displayName} is already unclaimed.`);
    if (!stock.listed) throw new HttpsError("failed-precondition", `${stock.displayName} is delisted.`);
    const ownerId = stock.ownerId!;
    const playerSnap = await tx.get(R.player(ownerId));

    tx.update(R.stock(stock.id), { ownerId: null, tickerChangedAt: FieldValue.delete() });
    if (playerSnap.exists) tx.update(R.player(ownerId), { isActive: false });
    const postRef = R.col("posts").doc();
    tx.set(postRef, systemPost(postRef.id, stock, `${stock.displayName} has left the market. Their stock keeps trading.`, state.currentWeek, now));
    tx.set(auditRef(), auditEntry(adminId, "unclaimStock", stock.id, { displayName: stock.displayName, formerOwnerId: ownerId }, now, serverId));
    return { stockId: stock.id, formerOwnerId: ownerId };
  });
});
