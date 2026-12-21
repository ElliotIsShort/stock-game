/** Demo stand-in for `firebase/functions`: calls go to the real functions code running in the page. */
import { invoke, ready } from "../backend";
import { getSessionUid } from "../session";
import { HttpsError } from "./functions-https";

export function getFunctions() {
  return { type: "functions" };
}
export function connectFunctionsEmulator() {
  /* no-op */
}

class FunctionsError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export function httpsCallable(_functions: unknown, name: string) {
  return async (data: unknown) => {
    await ready;
    try {
      return { data: await invoke(name, data, getSessionUid()) };
    } catch (err) {
      if (err instanceof HttpsError) throw new FunctionsError(`functions/${err.code}`, err.message, err.details);
      console.error(`[demo] ${name} failed`, err);
      throw new FunctionsError("functions/internal", err instanceof Error ? err.message : "Something went wrong.");
    }
  };
}
