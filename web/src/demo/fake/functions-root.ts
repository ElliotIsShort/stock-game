/** Demo stand-in for `firebase-functions` and `firebase-functions/v2`. */
const log =
  (level: "debug" | "info" | "warn" | "error") =>
  (...args: unknown[]) =>
    console[level]("[demo backend]", ...args);

export const logger = { debug: log("debug"), info: log("info"), log: log("info"), warn: log("warn"), error: log("error") };

export function setGlobalOptions(): void {
  /* no-op */
}
