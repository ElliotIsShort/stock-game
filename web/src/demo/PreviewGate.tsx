"use client";

/**
 * PR previews are for admins only: nothing of the demo is shown until the
 * visitor's REAL stonker.net account turns out to be an admin's.
 *
 * Previews are served from the same address as the live site, so the browser
 * already has that sign-in. "firebase/auth" is swapped for a fake in demo builds;
 * "@firebase/auth" is the same real SDK underneath it (installed by firebase),
 * and isn't swapped.
 *
 * This hides previews, it doesn't make them secret: the site is static files and
 * the repo is public. See docs/PR_PREVIEWS.md.
 */
import { useEffect, useState, type ReactNode } from "react";
import { getApps, initializeApp } from "@firebase/app";
import { browserLocalPersistence, getAuth, indexedDBLocalPersistence, initializeAuth, onAuthStateChanged, type Auth } from "@firebase/auth";
import { isRealAdmin } from "./previewAccess";

// Set by .github/workflows/preview.yml. Off for a demo run on your own machine.
const GATED = process.env.NEXT_PUBLIC_PREVIEW_ADMINS_ONLY === "true";
const apiKey = process.env.NEXT_PUBLIC_FIREBASE_API_KEY;
const projectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;

/** In full: the live site is outside this preview's base path (which a Next <Link> would add). */
const LIVE_SITE = "https://stonker.net/";

type Access = "checking" | "signedOut" | "notAdmin" | "error" | "admin";

function realAuth(): Auth {
  if (getApps().length) return getAuth();
  // Must be the default app with the live site's key: that's what the saved sign-in is filed under.
  const app = initializeApp({ apiKey, projectId, authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN, appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID });
  return initializeAuth(app, { persistence: [indexedDBLocalPersistence, browserLocalPersistence] });
}

export default function PreviewGate({ children }: { children: ReactNode }) {
  const [access, setAccess] = useState<Access>(GATED ? "checking" : "admin");

  useEffect(() => {
    if (!GATED) return;
    if (!apiKey || !projectId) {
      console.error("[preview] built without the Firebase settings, so nobody can be checked");
      setAccess("error");
      return;
    }
    let latest = 0;
    // Also fires when you sign in or out of stonker.net in another tab.
    const stop = onAuthStateChanged(realAuth(), async (user) => {
      const mine = ++latest;
      if (!user) return setAccess("signedOut");
      setAccess("checking");
      let result: Access;
      try {
        result = (await isRealAdmin(user, projectId)) ? "admin" : "notAdmin";
      } catch (err) {
        console.error("[preview] admin check failed", err);
        result = "error";
      }
      if (mine === latest) setAccess(result);
    });
    return () => {
      latest = -1;
      stop();
    };
  }, []);

  if (access === "admin") return children;
  if (access === "checking") return <main className="page"><p className="muted">Checking your account…</p></main>;
  return (
    <main className="page">
      <div className="card narrow">
        <h1>Admins only</h1>
        {access === "signedOut" && (
          <>
            <p className="muted">This is a test version of Stonker. Sign in on the main site as an admin and this page will open by itself.</p>
            <a className="button-link" href={LIVE_SITE} target="_blank" rel="noopener">Sign in on the main site</a>
          </>
        )}
        {access === "notAdmin" && (
          <>
            <p className="muted">This is a test version of Stonker, and your account isn&apos;t an admin.</p>
            <a className="button-link" href={LIVE_SITE}>Go to Stonker</a>
          </>
        )}
        {access === "error" && (
          <>
            <p role="alert" className="error">Couldn&apos;t check your account.</p>
            <button type="button" className="primary" onClick={() => window.location.reload()}>Try again</button>
          </>
        )}
      </div>
    </main>
  );
}
