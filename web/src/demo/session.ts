/** Who is signed in to the demo. Kept per tab, like a real session. */
const KEY = "demo:uid";

export function getSessionUid(): string | null {
  try {
    return window.sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function setSessionUid(uid: string | null): void {
  try {
    if (uid) window.sessionStorage.setItem(KEY, uid);
    else window.sessionStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}
