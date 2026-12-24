"use client";

import { useEffect } from "react";
import { applyTheme, getPrefs, watchSystemTheme } from "@/lib/prefs";
import { captureClaimCode, capturePartyCode } from "@/lib/claim";

const BASE_PATH = process.env.NEXT_PUBLIC_BASE_PATH || "";

/** App-wide browser side effects: keep the theme in sync and register the PWA service worker. */
export function ClientEffects() {
  // An invite link's or party QR code's code, kept for the registration form.
  useEffect(() => {
    captureClaimCode();
    capturePartyCode();
  }, []);

  useEffect(() => {
    applyTheme(getPrefs().theme);
    return watchSystemTheme();
  }, []);

  useEffect(() => {
    // Only in production builds: a caching worker in `next dev` serves stale bundles.
    // Never in demo builds (PR previews), which share the live site's origin.
    if (process.env.NODE_ENV !== "production" || process.env.NEXT_PUBLIC_DEMO === "true" || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker.register(`${BASE_PATH}/sw.js`, { scope: `${BASE_PATH}/` }).catch(() => undefined);
  }, []);

  return null;
}
