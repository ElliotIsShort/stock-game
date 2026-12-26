/**
 * Is this real Stonker account an admin? Asks the live game's Firestore for
 * admins/{uid} over plain HTTPS: demo builds swap the Firestore SDK for a fake,
 * and the security rules already let each person read only their own admin doc.
 */
export interface RealUser {
  uid: string;
  getIdToken: () => Promise<string>;
}

/** Throws if it couldn't find out, so callers never mistake "don't know" for a yes. */
export async function isRealAdmin(user: RealUser, projectId: string, fetcher: typeof fetch = fetch): Promise<boolean> {
  const token = await user.getIdToken();
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/admins/${encodeURIComponent(user.uid)}`;
  const res = await fetcher(url, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
  if (res.ok) return true;
  if (res.status === 404 || res.status === 403) return false;
  throw new Error(`Admin check failed (${res.status})`);
}
