# PR previews (demo mode)

Every pull request gets a **demo build** of the site at
`https://stonker.net/pr-preview/pr-<number>/`, linked in a comment on the PR.
It runs on fake data, entirely in the browser: no real players, nothing it can
break. Only admins can open it. The preview is deleted when the PR is merged or closed.

## Who can see a preview

Only admins of the live game. Previews share the live site's address, so the
browser already has your stonker.net sign-in: if you're signed in there as an
admin the preview just opens, otherwise it shows an "Admins only" page.
Signing in or out on stonker.net in another tab takes effect here too.

`web/src/demo/PreviewGate.tsx` wraps the whole page. It uses the real Firebase
sign-in and one read of your own `admins/{uid}` doc, and stays shut if it can't
check. That is the only thing in a preview that touches Firebase. It's switched
on by `NEXT_PUBLIC_PREVIEW_ADMINS_ONLY` in `preview.yml`, so a local demo is open.

**This hides previews; it doesn't make them secret.** The site is static files
and this repo is public, so someone determined could still read the code, the PR
or the built files on GitHub. Never put anything private in a demo.

## How to use a preview

- An orange bar on every page says **DEMO · PR #N**.
- **Persona picker:** sign in as Elliot (admin) or one of seven players. Any
  password also works on the normal sign-in form for `<name>@example.com`, and
  "Create account" makes a new demo user (approve them as the admin).
- **▶ Activity:** other players make a random trade every few seconds, so live
  things (ticker, charts, feed) move.
- **Reset:** throws your changes away and rebuilds the fake game. The world is
  kept in this browser's localStorage between visits otherwise.

The fake game is two servers ("DYF" with 8 players, "Work lot" with 3), about
3½ weeks of trades, posts, reactions and shorts, and three closed weeks with
reports and awards. It is built on first load (well under a second).

## How it works

The demo build (`NEXT_PUBLIC_DEMO=true`) swaps modules at build time
(`web/src/demo/aliases.json`, applied in `web/next.config.ts`):

| Real module | Demo stand-in (`web/src/demo/fake/`) |
|---|---|
| `firebase/app`, `firebase/auth`, `firebase/firestore`, `firebase/functions` | `app.ts`, `auth.ts`, `client-firestore.ts`, `client-functions.ts` |
| `firebase-admin/app`, `firebase-admin/firestore` | `admin-app.ts`, `admin-firestore.ts` |
| `firebase-functions`, `/v2`, `/v2/https`, `/v2/firestore`, `/v2/scheduler` | `functions-root.ts`, `functions-https.ts`, `functions-firestore.ts`, `functions-scheduler.ts` |

- `web/src/demo/store.ts` is an in-memory Firestore (documents, queries,
  transactions with conflict retry, batches, field values, live listeners,
  document triggers), saved to localStorage.
- `web/src/demo/backend.ts` bundles **the real Cloud Functions code**
  (`functions/src/index.ts`) into the page. A callable from the web app runs the
  real handler against the store, and Firestore triggers (`onStockTraded`,
  `checkPriceAlerts`, `discordDeliver`) fire on its writes. Schedules don't run.
  Discord never posts: the demo has no webhook.
- `web/src/demo/seed.ts` builds the fake game by *playing* it through those
  callables with a simulated clock.
- `web/src/demo/DemoBar.tsx` is the orange bar (loaded via
  `components/DemoBarSlot.tsx`, which compiles to nothing in a normal build).

So **new features normally work in the preview with no extra code**: if the
change is in `functions/`, `shared/` or `web/`, the preview runs it. Add to
`seed.ts` only when a feature needs data to be visible (e.g. a new document type).

The demo uses no Firestore security rules, so it doesn't show what a player
*can't* read. `npm run test:unit` runs `web/src/demo/demo.test.ts`, which seeds
the demo through the real functions, so a backend change that breaks the demo
fails CI.

## Hosting

Pages serves the `gh-pages` branch (Settings → Pages → Deploy from a branch).

- `.github/workflows/deploy-pages.yml` (push to `main`): tests, builds the real
  site, publishes it to the root of `gh-pages` with `CNAME`, leaving
  `pr-preview/` alone.
- `.github/workflows/preview.yml` (pull requests): builds the demo with
  `NEXT_PUBLIC_BASE_PATH=/pr-preview/pr-N` and publishes it with
  `rossjrw/pr-preview-action`, which comments and cleans up.

Previews share the live site's origin, so the live service worker ignores
`/pr-preview/`, demo builds don't register one, and demo storage keys start
with `demo:`.

## Running the demo locally

```
NEXT_PUBLIC_DEMO=true npm run dev -w web
```

## Tabs and parties

Every tab of the same preview shares one fake game and updates live, and each
tab has its own persona. So you can have the admin (or the TV) in one tab and a
player in another. While a party is on, **▶ Activity** makes quick 😀 / 😡 taps
by the other personas instead of normal trades, some with a reason, and now and
then a made-up guest signs up from the QR code.
