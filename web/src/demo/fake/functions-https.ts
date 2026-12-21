/** Demo stand-in for `firebase-functions/v2/https`. */

export class HttpsError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export interface CallableRequest<T = any> {
  data: T;
  auth?: { uid: string; token: Record<string, unknown> };
  rawRequest: unknown;
}

type Handler = (req: CallableRequest) => unknown;

/** A callable is just its handler, tagged so the demo backend can find it. */
export interface DemoCallable {
  (req: CallableRequest): Promise<unknown>;
  __demoCallable: true;
}

export function onCall(a: unknown, b?: Handler): DemoCallable {
  const handler = (typeof a === "function" ? a : b) as Handler;
  const fn = (async (req: CallableRequest) => handler(req)) as DemoCallable;
  fn.__demoCallable = true;
  return fn;
}

export function onRequest(): never {
  throw new Error("demo backend doesn't support onRequest");
}
