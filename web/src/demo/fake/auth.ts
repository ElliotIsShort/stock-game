/** Demo stand-in for `firebase/auth`: sign in as a fake persona; any password works. */
import { store } from "../store";
import { ready } from "../backend";
import { getSessionUid, setSessionUid } from "../session";
import { USERS_COLLECTION, type DemoUser } from "../personas";

type Listener = (user: DemoAuthUser | null) => void;

export interface DemoAuthUser {
  uid: string;
  email: string | null;
  displayName: string | null;
  emailVerified: boolean;
  isAnonymous: boolean;
  providerData: unknown[];
  getIdToken: () => Promise<string>;
}

const listeners = new Set<Listener>();

function toUser(u: DemoUser): DemoAuthUser {
  return { uid: u.uid, email: u.email, displayName: u.displayName, emailVerified: true, isAnonymous: false, providerData: [], getIdToken: async () => "demo-token" };
}

function lookup(uid: string | null): DemoAuthUser | null {
  if (!uid) return null;
  const u = store.get(`${USERS_COLLECTION}/${uid}`) as DemoUser | undefined;
  return u ? toUser(u) : null;
}

const auth = {
  get currentUser() {
    return lookup(getSessionUid());
  },
};
export type Auth = typeof auth;
export type User = DemoAuthUser;

export function getAuth() {
  return auth;
}
export function connectAuthEmulator() {
  /* no-op */
}

function notify() {
  const user = auth.currentUser;
  listeners.forEach((l) => l(user));
}

/** Switch persona (used by the demo bar). */
export function signInAs(uid: string | null) {
  setSessionUid(uid);
  notify();
}

export function onAuthStateChanged(_auth: unknown, listener: Listener) {
  let active = true;
  listeners.add(listener);
  ready.then(() => active && listener(auth.currentUser));
  return () => {
    active = false;
    listeners.delete(listener);
  };
}

function authError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

export async function signInWithEmailAndPassword(_auth: unknown, email: string) {
  await ready;
  const found = store.query({ collection: USERS_COLLECTION, filters: [{ field: "email", op: "==", value: email.trim().toLowerCase() }], orders: [] })[0];
  if (!found) throw authError("auth/invalid-credential", "No demo account with that email. Use the persona picker in the orange bar, or sign up.");
  signInAs((found.data as unknown as DemoUser).uid);
  return { user: auth.currentUser };
}

export async function createUserWithEmailAndPassword(_auth: unknown, email: string) {
  await ready;
  const clean = email.trim().toLowerCase();
  const exists = store.query({ collection: USERS_COLLECTION, filters: [{ field: "email", op: "==", value: clean }], orders: [] }).length > 0;
  if (exists) throw authError("auth/email-already-in-use", "That email already has a demo account.");
  const uid = `demo-user-${Date.now().toString(36)}`;
  store.commit([{ type: "set", path: `${USERS_COLLECTION}/${uid}`, data: { uid, email: clean, displayName: null } }]);
  signInAs(uid);
  return { user: auth.currentUser };
}

export async function signInWithPopup() {
  throw authError("auth/operation-not-supported-in-this-environment", "Google sign-in isn't available in the demo. Pick a persona in the orange bar.");
}

export class GoogleAuthProvider {}

export async function signOut() {
  signInAs(null);
}

export async function sendPasswordResetEmail() {
  /* pretend it was sent */
}
