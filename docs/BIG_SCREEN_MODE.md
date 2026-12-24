# Big Screen Mode — Design Spec

> **Status:** built (`ARCHITECTURE.md` §15). Written 2026-12-19, updated
> 2026-12-22 for PR previews and approval-gated backend deploys (§10), and
> 2026-12-24: **drama slider removed**, plus the changes marked † below.
> **Audience:** the agent implementing it. Read `docs/ARCHITECTURE.md`,
> `docs/PR_PREVIEWS.md` and `docs/DEPLOYING.md` first; this spec uses their
> names (`gameCall`, `gameCtx`, `serverPaths`, `quoteBuy`, …).
> **Inspiration:** an Onion skit where TV pundits' "personal stock" moves live as
> viewers react, so they start saying whatever makes the line go up.

---

## 1. Summary

At a party the admin puts a **big screen** on the TV: one live line graph of the
chosen players' share prices, plus a scoreboard, a feed of trade posts and a
sign-up QR code. While the mode is on, every player's phone gets **Quick Trade**:
two big buttons per stock, 😀 (buy) and 😡 (sell or short), each trading a
fixed £ amount the player has chosen. Trading fees are off. When the admin ends
the session, a recap goes to the feed and Discord.

Trades are **real**: they use real cash and holdings and count in the weekly
game. The only things the mode changes are fees, Discord noise and the phone UI.

## 2. Decisions (from the owner)

| Topic | Decision |
|---|---|
| Money | Real cash/holdings/shorts. **Trading fee = 0** for every trade on that server while the mode is on (quick or normal). |
| Quick amount | Each player sets their own fixed £ amount; every tap trades that amount. |
| 😡 with no shares | Auto-short the quick amount under the normal short rules (exposure cap, borrow fee, margin). Button greys out at the cap. † Repeated taps add to one short per stock. |
| Volatility † | Normal. Prices move exactly as far as the same trades would on any day, so anything that sinks at a party can be bought back up afterwards for the same money. (The original drama slider made pools shallower. It could sink a stock further than normal trading could lift it, and it created free money: at drama 3, £500 bought just before the end sold for £601 after.) |
| TV content | Live graph · per-player "since the party started" summary · feed of posts players type with their trades · QR code to sign up. |
| Y axis | Actual £ price, auto-scaled: a bit below the lowest line and a bit above the highest, animating as lines move. |
| Who can trade | Every player, any stock, including players not at the party. Quick Trade covers all stocks; on-screen ones come first. Normal trading stays open. |
| Who is on screen | Admin picks, and can change it live. |
| Sign-ups | Approval stays manual. The admin is alerted, and the feed shows "Joe Bloggs has requested an IPO". † Only for sign-ups from that party's QR code. |
| Discord | Per-trade posts muted while the mode is on; one recap post when it ends. |
| Ending | Admin stops it manually; a safety timeout (default 6 h) ends it if forgotten. † It never runs past the weekly close, and the start form says so. |
| Spam | Admin-set per-player cooldown between quick trades. |

## 3. Data model

New doc **`servers/{code}/meta/bigScreen`** (add it to `serverPaths`). It's a
separate doc rather than a field on `meta/state`, so live changes don't
re-render everything that watches state. Members can read it (same rule as
`meta/state`). Only functions write it.

```ts
interface BigScreenSession {
  active: boolean;
  sessionId: string;          // new id per session; ties trades/recap together
  startedAt: number;          // epoch ms
  startedBy: string;          // admin uid
  endsAt: number;             // safety timeout, or the weekly close if sooner
  endedAt?: number;
  shownStockIds: string[];    // stocks on the TV, in legend order
  windowMinutes: number;      // graph's rolling window, default 5
  cooldownSeconds: number;    // per-player gap between quick trades, default 2
  startPrices: Record<string, number>;  // every listed stock's price at start
  endReason?: "admin" | "timeout" | "weeklyClose" | "archived";
  recap?: BigScreenRecap;     // written when it ends; the TV's final screen
}
```

- **Server doc:** `bigScreenEndsAt` while a session is on, so the scheduler
  finds overdue ones with one query.
- **Trades:** add an optional `bigScreenSessionId` to `Trade` on every trade made
  while the mode is on (quick or normal), plus optional `quick: true` on quick
  trades. The recap and weekly report use these fields; nothing else changes.
- **Player:** add optional `lastQuickTradeAt` (cooldown, checked in the transaction).
- **Quick amount:** client-side preference (`lib/prefs.ts`, per server via
  `storageKey`). The server only checks it against cash and the bounds in §6.

## 4. Mechanics

### 4.1 Fees off
`trade`, `openShort` and `closeShort` already read config inside their
transaction. They also read `meta/bigScreen` (one extra read) and use
`feePct = session.active ? 0 : cfg.tradingFeePct`. With no fees, the prize pool
gets nothing from party trades, and that's intended.

### 4.2 Pool depth †
Unchanged. There is no pool scaling, so margin calls, net worth, forced sales
and the weekly top-up all work as normal during a party.

`closeWeek` ends an active session first so its recap lands in the right week.
`archiveServer` ends it too, `resetGame` deletes it, and `delistPlayer` just
takes that stock off the TV.

### 4.3 `quickTrade` callable
`quickTrade { serverId, stockId, direction: "up" | "down", amount }`, where
`amount` is £. One transaction:

1. The usual `gameCtx` checks; the session must be active; `amount` within bounds; not your own stock.
2. Cooldown: refuse if `now − lastQuickTradeAt < cooldownSeconds`, with
   `failed-precondition` and `details.retryInMs`.
3. Route:
   - **up (😀):** if you have an open short on this stock, buy it back with up to
     £`amount` (closing the oldest short first, partial if needed; the covered
     part is filed as its own closed short). Otherwise buy
     £`amount`. Clamp to cash; refuse if cash < £1.
   - **down (😡):** if you hold shares, sell £`amount` worth (shares =
     `S·X / (C − X)`, the inverse of `quoteSell` with zero fee), or all of them
     if you hold less. If you hold none, open a short with proceeds ≈ £`amount`
     under the normal cap, added to the short you already have on this stock if
     there is one †. Refuse with a clear reason at the cap.
4. Reuse the existing internals (`quoteBuy`/`quoteSell`/`quoteCloseShort`,
   `applyPool`, `priceTick`, holding/short updates, `announceTrade`) instead of
   copying them. Refactor `trade`/`shorts` into shared transaction helpers if
   needed.
5. Return `{ tradeId, kind, shares, cash, priceAfter }` so the phone can offer
   "add a post" linked to that trade (`createPost` already accepts `linkedTradeId`).

### 4.4 Discord
While active, `announceTrade` and record announcements (`priceTick`
ATH/ATL) **don't enqueue** routine Discord items for that server. High-priority
items unrelated to trading (margin calls, bankruptcy) still go out. On end, one
high-priority recap message (§4.6).

### 4.5 IPO requests (sign-ups during a party)
There's no phone push in the app today (the service worker only caches). Version 1:

- † The TV's QR code carries a party code, `?party=<serverId>-<sessionId>`, which the
  sign-up sends to `register`. Sign-ups don't say which game they're for, so
  without it someone joining another game would show up on this TV. If the code
  matches that server's active session:
  - System feed post: **"📈 Joe Bloggs has requested an IPO"** (name only).
  - An `AppNotification` (new `kind: "registration"`, link `/admin/`) for each admin
    who is a member there, so the bell toasts it.
  - A toast on the **TV** (§5.1), so the admin sees it in the room.
  - One Discord message that @mentions only those admins (high priority, exempt
    from the mute), which is what reaches a phone.
- No code, a wrong one or a finished party: an ordinary sign-up, no announcement.
- Out of scope for now: real web push (FCM). It needs a VAPID key, a token store
  and the PWA installed on iPhones. It would be its own feature.

### 4.6 Ending and recap
`endBigScreen` (admin) or `closeScheduler` (already runs every minute, so check
`endsAt` there; **don't add a scheduled job**, because the free tier allows 3)
does this in one transaction: set `active: false, endedAt`, and write the recap
from `trades where bigScreenSessionId == id`:

- each shown stock: start price → end price, % change, high/low of the night
- biggest riser and faller, most-traded stock, most active trader (tap count),
  total trades, total volume
- feed system post plus the Discord recap; the TV switches to a "final results" view.

Add `recapBigScreen(trades, startPrices)` to `shared/` as a pure, unit-tested
function.

## 5. UI

### 5.1 TV page: `/bigscreen/` (admin only)
Opened on a browser signed in as the admin (laptop on HDMI or the TV's browser).
Full-screen, dark, large type, nothing to click once it's running.

- **Graph (about 70% width):** one step line per shown stock (price holds until
  the next trade), each with its own colour and an avatar plus name label at the
  line's right end. Rolling `windowMinutes` window that scrolls with time, even
  when nobody trades. **Auto-scaled y axis:** min/max of the visible lines with
  about 10% padding, eased when it changes. Reuse `lib/chart.ts` helpers
  (`niceScale`, easing), but build a multi-series chart; `LineChart` is
  single-series.
- **Since-the-party-started panel:** one row per shown stock: avatar, name,
  price, ▲/▼ % change since `startPrices`, sorted by change, rows animating when
  the order changes.
- **Trade-post feed:** posts created since `startedAt` (trade-linked first, plus
  standalone posts), newest on top, showing the linked trade summary
  ("😡 Sam sold £20 of Elliot: 'he's been talking about crypto again'").
  Exclude system posts other than IPO requests.
- **QR code:** links to the site's sign-up with the party code (§4.5; no `?s=`, approval still picks the server).
  Generate it client-side (e.g. the `qrcode` package; the site is a static export).
- **Toasts:** IPO requests and big moves (a stock ±5% within a minute †: 10%
  suited the drama slider, and is rare at normal depth).
- **Data:** listen to `stocks` (already loaded), `meta/bigScreen`, and
  `trades where createdAt >= max(startedAt, now − windowMinutes)` to draw the
  series. Seed each line from the last price before the window
  (`priceBefore` of the first trade in the window, else the current price).
  Phones don't listen to `trades`, so Firestore reads stay small.

### 5.2 Admin controls (Admin page → "Big Screen")
Start form: shown stocks (checkboxes, default every listed stock, or the busiest
12), cooldown (0–30 s), window (1/5/15 min), safety timeout (1–12 h, default 6;
say if the weekly close will end it sooner †). While running: edit the shown
stocks, window and cooldown live, "Open TV view", and
"End party" (confirm first). Every change is audited (`auditEntry`).

### 5.3 Phones: Quick Trade
- When `meta/bigScreen.active`, a slim banner on every page reads "🎉 Party mode:
  fees off. Quick Trade →".
- **`/quick/` page:** amount chips at the top (£5 / £10 / £25 / £50 / custom),
  remembered on the device. Below that, a card per stock (on-screen stocks first,
  then the rest): avatar, name, price, % since the party started, and two big
  buttons: **😀** green and **😡** red. Your own stock shows without buttons.
  😡 reads "Short" when you hold none and greys out at the short cap.
- After a tap: sound and haptics (`playSound`, `navigator.vibrate`), the button
  shows the cooldown countdown, and a small "Say why?" link opens the post
  composer linked to that trade.
- Errors (cooldown, cash, cap) show inline on the card, never in a modal.

## 6. Bounds and validation

| Value | Bounds |
|---|---|
| quick amount | £1 – £10,000, server clamps to cash |
| cooldownSeconds | 0 – 30 |
| windowMinutes | 1 – 60 |
| timeout | 1 – 12 hours |
| shownStockIds | 1 – 12 listed stocks of that server |

## 7. Implementation order

1. `shared/`: `BigScreenSession` type, quick-trade routing helpers
   (sell-shares-for-£X, short-for-£X), `recapBigScreen`, plus unit tests.
2. Functions: `meta/bigScreen` path and rules, `startBigScreen` /
   `updateBigScreen` / `endBigScreen`, fee-off in `trade`/shorts,
   end before weekly close/archive, timeout in `closeScheduler`,
   `quickTrade`, Discord mute, IPO feed post and notifications. Integration tests.
3. Web: admin controls, `/quick/`, the banner, `/bigscreen/`.
4. Update `ARCHITECTURE.md` (new doc, callables, fields) and add a dev diary entry.

Ship it as a few PRs rather than one huge one, e.g. (1) shared + functions +
tests, (2) admin controls + `/quick/` + banner, (3) `/bigscreen/`. Each PR gets
its own preview (§10).

## 8. Tests that must exist

- Starting and ending a session changes nothing on any stock.
- Buying at a party and selling afterwards costs the normal fee, never makes money.
- Fees are 0 during the session and normal straight after.
- `quickTrade` routing: buy · close short first · partial sell · sell all · short · cap refusal · cooldown refusal · own stock refusal.
- Repeated 😡 taps leave one short; partial buy-backs add up.
- A weekly close during a session ends it first.
- The IPO post only appears in the party whose code the sign-up carried.
- Recap numbers match a hand-built trade list.

## 9. Open points (decide during build, low risk)

- Whether the TV view should also work for a non-admin "display" login (for now: admin only).

Decided 2026-12-24:

- Big-move toast: 5% in 60 s.
- Quick trades don't get their own feed items. Each party is **one** feed item,
  which opens to show them grouped by stock ("Sam 😡 ×6 £60"). A trade someone
  explains with "Say why?" still shows, as that person's post. Normal trades made during a
  party show as usual.

### Later ideas (not planned yet)

- A **history page** for past parties: the night in more detail, with its trades,
  as a timeline or even a newspaper front page. The data is already kept: every
  trade has its `bigScreenSessionId`, and the session doc lists past parties
  (`past`). Only the latest party's recap is kept in the session doc; older ones can be
  worked out again from their trades.

## 10. Building, previewing and shipping (added 2026-12-22)

Elliot works from his phone: he asks for a change, Claude builds it and opens a
PR, he tries the **PR preview**, then merges. Claude never merges.

**Each PR**
- Branch from `main`. Open a PR whose description has a plain summary, a
  **"How to try it"** section (which persona, which page, what to tap) and a
  **"Touches the backend?"** line.
- CI runs typecheck, unit tests (including the demo test), integration tests
  (Firestore emulator) and a production website build. Claude's workspace can
  run typecheck, unit tests and both builds. The emulator download
  (`storage.googleapis.com`) is blocked there, so integration tests run in CI only.
- Before handing over, build the demo locally
  (`NEXT_PUBLIC_DEMO=true NEXT_PUBLIC_BASE_PATH=/pr-preview/pr-0 npm run build -w web`),
  serve it under `/pr-preview/pr-0/` and click through it in headless Chrome
  (Playwright + `/usr/bin/google-chrome` are in the workspace): phones at
  390×844, the TV page at 1920×1080. Then open the real preview link from the PR
  comment and check it again. **Also run a normal build from a clean `.next`**
  (`rm -rf web/.next`): a stale cache once hid a broken production build.

**PR previews and this feature** (`docs/PR_PREVIEWS.md`)
- The preview runs the **real Cloud Functions code** in the browser against an
  in-memory Firestore. So `startBigScreen`, `updateBigScreen`, `endBigScreen`,
  `quickTrade` and the trade/margin changes work in previews automatically, as
  long as they're exported from `functions/src/index.ts`.
- The in-memory store implements only the Firestore API the code uses today. If
  new code uses something it lacks, it throws "demo store doesn't support …".
  Extend `web/src/demo/store.ts` / `fake/admin-firestore.ts` /
  `fake/client-firestore.ts` in the same PR, with a test.
- **Schedules don't run in the demo,** so the safety timeout (checked in
  `closeScheduler`) can't be seen there. Cover it with a unit test.
  Discord never posts in the demo either.
- **Trying it in a preview:** sign in as **Elliot (admin)** → Admin → Big
  Screen → start a party → open `/bigscreen/` (on a phone it's just a small
  TV). Switch persona to **Alice** in another tab for Quick Trade, since each tab
  keeps its own persona. **▶ Activity** in the orange bar makes random trades.
  Consider making it use `quickTrade` while a party is active, so the TV graph
  moves during testing.
- Keep `web/src/demo/demo.test.ts` passing, and add a demo test that starts a
  session, makes quick trades (both directions, including auto-short) and ends
  it, checking money, prices and pools add up.

**Shipping**
- Merging deploys automatically (`docs/DEPLOYING.md`). This feature changes
  `functions/` and `shared/`, so after merging Elliot gets a GitHub approval
  request for the **backend** deploy. The website deploy waits for it, so the
  new UI never goes live before its callables exist.
- Don't add scheduled functions (free-tier limit); reuse `closeScheduler`.
- The live game has 5 real players. Anything that touches fees, shorts or trading
  must leave production unchanged when no party is active; tests should prove it.
