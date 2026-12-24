/**
 * The demo "server": the REAL Cloud Functions code (functions/src), bundled into
 * the page and running against the in-memory store. Callables are found by
 * their export name, exactly as Firebase deploys them.
 */
import * as functions from "../../../functions/src/index";
import { HttpsError, type CallableRequest } from "./fake/functions-https";
import { store, clone } from "./store";
import { USERS_COLLECTION, type DemoUser } from "./personas";
import { seedDemo } from "./seed";

type Callable = (req: CallableRequest) => Promise<unknown>;

const callables = new Map<string, Callable>();
for (const [name, value] of Object.entries(functions)) {
  if (typeof value === "function" && (value as { __demoCallable?: boolean }).__demoCallable) callables.set(name, value as unknown as Callable);
}

export function hasCallable(name: string): boolean {
  return callables.has(name);
}

/** Call a Cloud Function as `uid` (null = signed out). */
export async function invoke<T = unknown>(name: string, data: unknown, uid: string | null): Promise<T> {
  const fn = callables.get(name);
  if (!fn) throw new HttpsError("unimplemented", `The demo has no function called ${name}.`);
  const user = uid ? (store.get(`${USERS_COLLECTION}/${uid}`) as DemoUser | undefined) : undefined;
  const req: CallableRequest = {
    data: clone(data ?? {}),
    auth: uid ? { uid, token: { email: user?.email ?? `${uid}@example.com`, email_verified: true } } : undefined,
    rawRequest: {},
  };
  return clone((await fn(req)) as T);
}

async function boot(): Promise<void> {
  store.followOtherTabs();
  if (store.load()) return;
  await seedDemo();
  store.save();
}

/** Resolves once the demo world exists (loaded from this browser, or freshly seeded). */
export const ready: Promise<void> =
  typeof window === "undefined"
    ? new Promise(() => undefined)
    : boot().catch((err) => {
        console.error("[demo] couldn't build the demo world", err);
        throw err;
      });

export function resetDemo(): void {
  store.persist = false;
  store.clearSaved();
  try {
    window.sessionStorage.clear();
  } catch {
    /* ignore */
  }
  window.location.reload();
}
