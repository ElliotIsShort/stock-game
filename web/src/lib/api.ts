"use client";

import { httpsCallable } from "firebase/functions";
import type { AlertDirection, BigScreenRecap, BigScreenSession, BigScreenSettings, DevlogEntry, GameConfig, Post, PriceAlert, PrizeWinner, QuickDirection, QuickTradeResult, ReactionType, Short, TouchResult, Trade, TradeSide } from "@fsm/shared";
import { fb } from "./firebase";

/**
 * The server (game) the user is viewing. `GameProvider` sets it before any
 * child renders, and remounts on a change, so a request can never go to the
 * wrong server. Admin calls that target another one pass `serverId` explicitly.
 */
let currentServer: string | null = null;
export function setApiServer(id: string | null): void {
  currentServer = id;
}

/** Every callable that acts inside one server. `register`, `rejectPlayer`, the devlog and `createServer` are global. */
const SERVER_SCOPED = new Set([
  "touch", "setDiscordId", "createAlert", "cancelAlert", "markNotificationsRead", "testDiscord", "sendDiscordDigest", "trade",
  "createPost", "toggleReaction", "setStockPhoto", "approvePlayer", "addPlayerToServer", "deletePost", "delistPlayer", "updateConfig",
  "runWeeklyClose", "setCloseTime", "resetGame", "updateContent", "renamePlayer", "openShort", "closeShort", "setTicker",
  "setDiscordWebhook", "archiveServer", "unarchiveServer", "renameServer", "listUnclaimedStock", "unclaimStock",
  "startBigScreen", "updateBigScreen", "endBigScreen", "quickTrade",
]);

async function call<Req, Res>(name: string, data: Req, serverId?: string | null): Promise<Res> {
  const fn = httpsCallable<unknown, Res>(fb().functions, name);
  const target = serverId ?? currentServer;
  const payload = SERVER_SCOPED.has(name) ? { ...(data as object), serverId: target } : data;
  const res = await fn(payload);
  return res.data;
}

/** Thin typed wrappers around the Cloud Functions. All balance changes happen server-side. */
export const api = {
  /**
   * `claim` is an invite link's code (an unclaimed stock they were invited to take over) and `party` the TV's QR
   * code (announces the sign-up at that party), if they arrived through one.
   */
  register: (displayName: string, claim?: string | null, party?: string | null) =>
    call<{ displayName: string; claim?: string; party?: string }, { ok: true }>("register", { displayName, ...(claim ? { claim } : {}), ...(party ? { party } : {}) }),
  touch: () => call<object, TouchResult>("touch", {}),
  /** Link your Discord user ID (or null to unlink) so Discord posts can @mention you. */
  setDiscordId: (discordId: string | null) => call<{ discordId: string | null }, { ok: true; discordId: string | null }>("setDiscordId", { discordId }),
  createAlert: (req: { stockId: string; direction: AlertDirection; price: number; discord: boolean }) => call<typeof req, PriceAlert>("createAlert", req),
  cancelAlert: (alertId: string) => call<{ alertId: string }, { ok: true }>("cancelAlert", { alertId }),
  markNotificationsRead: (ids?: string[]) => call<{ ids?: string[] }, { updated: number }>("markNotificationsRead", ids ? { ids } : {}),
  testDiscord: () => call<object, { ok: boolean; error?: string }>("testDiscord", {}),
  sendDiscordDigest: () => call<object, { sent: number; skipped?: string }>("sendDiscordDigest", {}),
  trade: (req: { stockId: string; side: TradeSide; amount: number; postText?: string }) => call<typeof req, Trade>("trade", req),
  /** Party mode: one 😀 / 😡 tap for £`amount`. */
  quickTrade: (req: { stockId: string; direction: QuickDirection; amount: number }) => call<typeof req, QuickTradeResult>("quickTrade", req),
  createPost: (req: { text: string; taggedStockId?: string | null; linkedTradeId?: string | null }) => call<typeof req, Post>("createPost", req),
  toggleReaction: (postId: string, reaction: ReactionType) => call("toggleReaction", { postId, reaction }),
  /**
   * Set your own stock photo (data URL), or pass null to remove. Admins can pass another stock's id to remove its
   * photo, or to set one on an unclaimed stock.
   */
  setStockPhoto: (photo: string | null, stockId?: string) =>
    call<{ photo: string | null; stockId?: string }, { ok: true; hasPhoto: boolean }>("setStockPhoto", stockId ? { photo, stockId } : { photo }),
  /** Admin: list a stock for someone with no account. Ticker and photo are optional. */
  listUnclaimedStock: (req: { displayName: string; ticker?: string; photo?: string | null }) =>
    call<typeof req, { stockId: string; displayName: string; ticker: string; listingPrice: number }>("listUnclaimedStock", req),
  /** Admin: detach a stock from its player. The stock keeps trading unclaimed; the player is deactivated. */
  unclaimStock: (stockId: string) => call<{ stockId: string }, { stockId: string; formerOwnerId: string }>("unclaimStock", { stockId }),
  // Admin
  startBigScreen: (req: BigScreenSettings & { timeoutHours: number }) => call<typeof req, BigScreenSession>("startBigScreen", req),
  updateBigScreen: (patch: Partial<BigScreenSettings>) => call<typeof patch, BigScreenSession>("updateBigScreen", patch),
  endBigScreen: () => call<object, { sessionId: string; recap: BigScreenRecap }>("endBigScreen", {}),
  setMaintenance: (enabled: boolean) => call<{ enabled: boolean }, { enabled: boolean }>("setMaintenance", { enabled }),
  /** Approve a pending registration into a chosen server; `claimStockId` ties them to an unclaimed stock there instead of listing a new one. */
  approvePlayer: (uid: string, serverId: string, claimStockId?: string) =>
    call<{ uid: string; claimStockId?: string }, { startingCash: number; listingPrice: number; displayName: string; claimed: boolean }>(
      "approvePlayer",
      claimStockId ? { uid, claimStockId } : { uid },
      serverId,
    ),
  /** Add an already-approved user to another server (optionally under a different name there). */
  addPlayerToServer: (uid: string, serverId: string, displayName?: string, claimStockId?: string) =>
    call<{ uid: string; displayName?: string; claimStockId?: string }, { startingCash: number; listingPrice: number; displayName: string; claimed: boolean }>(
      "addPlayerToServer",
      { uid, ...(displayName ? { displayName } : {}), ...(claimStockId ? { claimStockId } : {}) },
      serverId,
    ),
  createServer: (req: { name: string; closesAt: number; copyConfigFrom?: string }) =>
    call<typeof req, { serverId: string; name: string }>("createServer", req),
  archiveServer: (serverId: string) => call<object, { serverId: string; status: string }>("archiveServer", {}, serverId),
  unarchiveServer: (serverId: string) => call<object, { serverId: string; status: string }>("unarchiveServer", {}, serverId),
  renameServer: (serverId: string, name: string) => call<{ name: string }, { serverId: string; from: string; to: string }>("renameServer", { name }, serverId),
  /** Set (or clear with "") a server's Discord webhook. The URL is write-only: it can never be read back. */
  setDiscordWebhook: (serverId: string, url: string) => call<{ url: string }, { ok: true; set: boolean }>("setDiscordWebhook", { url }, serverId),
  rejectPlayer: (uid: string) => call("rejectPlayer", { uid }),
  deletePost: (postId: string, reason?: string) => call("deletePost", { postId, reason }),
  delistPlayer: (uid: string) => call<{ uid: string }, { payouts: { uid: string; cash: number }[] }>("delistPlayer", { uid }),
  /** Delist an unclaimed stock (no account to deactivate). */
  delistStock: (stockId: string) => call<{ stockId: string }, { payouts: { uid: string; cash: number }[] }>("delistPlayer", { stockId }),
  /** Rename an unclaimed stock. */
  renameStock: (stockId: string, displayName: string) =>
    call<{ stockId: string; displayName: string }, { ok: true; from: string; to: string }>("renamePlayer", { stockId, displayName }),
  updateConfig: (patch: Partial<GameConfig>) => call<{ patch: Partial<GameConfig> }, GameConfig>("updateConfig", { patch }),
  runWeeklyClose: (expectedWeek: number) =>
    call<{ expectedWeek: number }, { closed: boolean; week?: number; winners?: PrizeWinner[]; prize?: number; reason?: string }>(
      "runWeeklyClose",
      { expectedWeek },
    ),
  /** Set the exact instant (epoch ms) the current week closes. */
  setCloseTime: (closesAt: number) =>
    call<{ closesAt: number }, { week: number; closesAt: number; previous: number }>("setCloseTime", { closesAt }),
  resetGame: (confirm: string) =>
    call<{ confirm: string }, { deleted: Record<string, number>; requeued: number; declined: number }>("resetGame", { confirm }),
  updateContent: (patch: { rules?: string; changelog?: string }) => call<typeof patch, { ok: true }>("updateContent", patch),
  /** Create a dev diary entry, or edit one by passing its id. */
  saveDevlogEntry: (entry: { id?: string; title: string; body: string; date: number }) => call<typeof entry, DevlogEntry>("saveDevlogEntry", entry),
  deleteDevlogEntry: (id: string) => call<{ id: string }, { ok: true }>("deleteDevlogEntry", { id }),
  importDevlog: () => call<object, { added: string[] }>("importDevlog", {}),
  renamePlayer: (uid: string, displayName: string) =>
    call<{ uid: string; displayName: string }, { ok: true; from: string; to: string }>("renamePlayer", { uid, displayName }),
  openShort: (req: { stockId: string; shares: number; postText?: string }) => call<typeof req, Short>("openShort", req),
  closeShort: (req: { shortId: string; postText?: string }) => call<typeof req, Short>("closeShort", req),
  /** Change your own ticker; admins can pass another stock's id (or the uid of the player who owns it). */
  setTicker: (ticker: string, stockId?: string) =>
    call<{ ticker: string; stockId?: string }, { ticker: string; changed: boolean }>("setTicker", stockId ? { ticker, stockId } : { ticker }),
};

export function errorMessage(err: unknown): string {
  if (err && typeof err === "object" && "message" in err) return String((err as { message: string }).message);
  return "Something went wrong.";
}
