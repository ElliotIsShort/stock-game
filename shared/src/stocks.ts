/**
 * Stocks and the players who own them. A stock normally belongs to one player
 * (`ownerId`), but an admin can list an UNCLAIMED stock for someone who has no
 * account yet (`ownerId: null`) and tie it to their player when they join.
 *
 * Stocks listed for a player at approval use the player's uid as their id, so
 * `id === ownerId` for those. A claimed stock keeps the id it was listed
 * with, so never assume the two are equal: look the stock up by owner.
 */
import { isServerCode } from "./servers";

export interface OwnedStock {
  id: string;
  ownerId: string | null;
}

/** The stock a player owns, if any. */
export function stockOfPlayer<S extends OwnedStock>(stocks: readonly S[], uid: string): S | undefined {
  return stocks.find((s) => s.ownerId === uid);
}

/** A stock by its id, or else the stock owned by that player uid. */
export function resolveStock<S extends OwnedStock>(stocks: readonly S[], idOrUid: string): S | undefined {
  return stocks.find((s) => s.id === idOrUid) ?? stockOfPlayer(stocks, idOrUid);
}

export function isUnclaimed(stock: { ownerId: string | null }): boolean {
  return stock.ownerId == null;
}

// ---------- Invite codes ----------
// An invite link carries `?claim=<code>`; the code names one unclaimed stock so
// the sign-up arrives pre-matched to it. It is a hint for the admin, never
// access: approval still decides.

const STOCK_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export interface ClaimTarget {
  serverId: string;
  stockId: string;
}

export function claimCode(t: ClaimTarget): string {
  return `${t.serverId}-${t.stockId}`;
}

export function parseClaimCode(raw: unknown): ClaimTarget | null {
  if (typeof raw !== "string") return null;
  const i = raw.indexOf("-");
  if (i < 0) return null;
  const serverId = raw.slice(0, i);
  const stockId = raw.slice(i + 1);
  if (!isServerCode(serverId) || !STOCK_ID_RE.test(stockId)) return null;
  return { serverId, stockId };
}
