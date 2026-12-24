import { parseClaimCode, parsePartyCode } from "@fsm/shared";

/**
 * Invite links: an admin shares `…/?claim=<code>` for an unclaimed stock. The
 * code is remembered for this browser tab (sign-in can drop the query string)
 * and sent with the registration, so the sign-up reaches the admin already
 * matched to that stock. It is only a hint: approval decides.
 */
const KEY = "fsm:claim";

/** Call on page load: stash a valid `?claim=` code. */
export function captureClaimCode(): void {
  const code = new URLSearchParams(window.location.search).get("claim");
  if (code && parseClaimCode(code)) sessionStorage.setItem(KEY, code);
}

export function pendingClaimCode(): string | null {
  return typeof window === "undefined" ? null : sessionStorage.getItem(KEY);
}

export function clearClaimCode(): void {
  sessionStorage.removeItem(KEY);
}

/** The link an admin sends to the person behind an unclaimed stock. */
export function inviteUrl(code: string): string {
  const base = process.env.NEXT_PUBLIC_BASE_PATH || "";
  return `${window.location.origin}${base}/?claim=${encodeURIComponent(code)}`;
}

// The TV's QR code works the same way: `?party=<code>` says which party a sign-up
// came from, so it can be announced there. People who already play just land on Quick Trade.
const PARTY_KEY = "fsm:party";

export function capturePartyCode(): void {
  const code = new URLSearchParams(window.location.search).get("party");
  if (code && parsePartyCode(code)) sessionStorage.setItem(PARTY_KEY, code);
}

export function pendingPartyCode(): string | null {
  return typeof window === "undefined" ? null : sessionStorage.getItem(PARTY_KEY);
}

export function clearPartyCode(): void {
  sessionStorage.removeItem(PARTY_KEY);
}

export function partyUrl(code: string): string {
  const base = process.env.NEXT_PUBLIC_BASE_PATH || "";
  return `${window.location.origin}${base}/quick/?party=${encodeURIComponent(code)}`;
}
