# Friend Stock Market — Architecture & Feature Reference

> **Audience:** future agents and developers iterating on this project.
> **Purpose:** an up-to-date map of what exists, how it is wired together, and
> where it diverges from the original design document. Read this before making
> changes — it is the single source of truth for the current layout, and it
> notes every feature that was added beyond the original spec.

---

## 1. What this is

A play-money social trading game for small friend groups (10–20 people each). The owner can run several independent games ("servers", §11) on one site; nothing crosses between them. Everything below describes ONE server unless it says otherwise. Every
player is simultaneously a **trader** and a **tradable stock** named after
themselves. Players trade each other's stock against a constant-product AMM;
**prices move only from trades** — never from a system judgement of news. A
single chronological feed mixes trades and posts so players invent the story
behind each price move themselves.

All currency is fictional. There are no real-money purchases.

The original concept and mechanics are specified in the design document that
seeded the project (constant-product AMM, weekly close, CEO bonus, leaderboard,
feed). This document describes what was actually built, which is a **superset**
of that design — see §9 for the delta.

---

## 2. Repository layout (monorepo, npm workspaces)

```
stock-game/
├── shared/      Pure TypeScript game logic + Firestore types. No I/O.
│               Imported by BOTH the server and the client so previews and
│               the real trades run identical maths. Published as @fsm/shared.
├── functions/   Firebase Cloud Functions v2. The ONLY writer of game data.
│               Bundled with esbuild (shared/ is inlined, nothing to publish).
├── web/         Next.js 16 static export for GitHub Pages. Reads Firestore
│               live; every mutation goes through a callable function.
├── firestore.rules        All client writes denied; reads gated by membership.
├── firestore.indexes.json Composite indexes for the feed/portfolio queries.
├── firebase.json          Firestore + functions config, emulator ports.
├── scripts/               migrate-to-servers.mjs + delete-legacy.mjs (one-off migration, §11.5), generate-icons.mjs.
├── .github/workflows/     Pages deploy (tests first).
└── docs/                  This file + operational guides.
```

**Trust boundary:** the browser can read game data but can never write it.
`cash`, `poolCash`, `poolShares`, `price` only ever change inside a Cloud
Function transaction using the Admin SDK (which bypasses security rules). This
is the single most important invariant in the codebase — never add a client
write path to game state.

---

## 3. `shared/` — pure game logic (`shared/src/`)

Every module here is side-effect free and unit-tested against the design doc.
`index.ts` re-exports all of it. (`netWorthSeries.ts`: `pushSeriesPoint` coalescing, `downsampleSeries`, `mergeNetWorthPoints`, `seriesDocId`, `NET_WORTH_SERIES_MAX` = 500, `NET_WORTH_SERIES_WEEKS` = 8.) Timestamps are epoch-milliseconds (numbers)
everywhere so the same types work on server, client and in stored reports.

| File | Responsibility |
|---|---|
| `amm.ts` | Constant-product AMM: `quoteBuy`, `quoteSell`, `targetPoolCash`, `listingPool`, `topUpPool`. |
| `economy.ts` | Money rules: `startingCash`, `listingPrice`, `netWorth`, `leaderboardScore`, `weeklyGrowth`, `prizeSplit`/`weeklyPrizeWinners`, `ceoBonus`, `isIdleSince`, `roundMoney`, `median`/`mean`, epsilons. |
| `positions.ts` | `positionFromTrades` — average-cost unrealised P/L for a holding. |
| `shorts.ts` | Synthetic short quotes: `quoteOpenShort`, `quoteCloseShort`, exposure/capital/borrow-fee helpers. |
| `margin.ts` | `marginStatus` (ok/warn/call from cover cost vs cash), `coverCost`, `nextMarginFlags` (warn-once / call / clear state machine), `planLiquidation` (minimal forced sale), `MARGIN_CALL_MS` (7 days), `ceilPenny`. |
| `bankruptcy.ts` | `settleDebt` — liquidate all holdings, pay creditors proportionally, flag bankrupt (the forced liquidation's last resort). |
| `report.ts` | `WeeklyReport` shape, `mechanicsExplainer`, `reportToMarkdown` (incl. an optional "Forced liquidations" section), `summariseLiquidations` (groups a week's forced trades), `prizeSplitText`, `reportWinners` (reads pre-split reports' single `winner` too). |
| `content.ts` | `SiteContent` (rules + changelog), defaults, `MAX_CONTENT_LENGTH`. |
| `photo.ts` | Avatar validation: `parsePhotoDataUrl`, `PHOTO_SIZE_PX`, `MAX_PHOTO_BYTES`. |
| `config.ts` | `DEFAULT_CONFIG`, `CONFIG_BOUNDS`, `mergeConfig`, `validateConfigPatch`. |
| `ticker.ts` | Stock tickers: `validateTicker` (2–5 letters A–Z), `tickerCandidates`/`defaultTicker` (from the name), `assignTickers` (stored ticker, or a deterministic legacy default in listing order). |
| `discord.ts` | `DiscordMessage` + builders (`bigTradeMessage`, `listingMessage`, `bankruptcyMessage`, `recordMessage`, `alertMessage`, `weeklyCloseMessage`, `digestMessage`), `renderWebhookBody` (token → mention, `allowed_mentions` = only resolved users, Discord length limits), `escapeUserText`, `rateDecision`. |
| `stockStats.ts` | `priceTick` (all-time high/low + once-a-week record announcements), `holdingAfterBuy`/`holdingAfterSell` (cost basis + holding run). |
| `awards.ts` | `AWARD_META`, `computeAwards` (the five weekly awards), `badgesFor` (profile badges from reports). |
| `standings.ts` | `computeStandings`: net worth (less open-short liability), score and rank, shared by the client and `touch`. |
| `recap.ts` | `Recap`/`TouchResult` shapes, `recapTraders`. |
| `alerts.ts` | `validateAlert`, `alertFires`, `alertSummary`. |
| `schedule.ts` | The close time lives in `meta/state.closesAt`. `advanceClosesAt` (+7 days from the previous close, then whole weeks until it's in the future), `effectiveClosesAt` / `legacyClosesAt` (state from before `closesAt`: next Sunday 20:00 UTC, or a just-missed slot the old cron still owed), `closeTimeError` (admin input: ≥5 minutes ahead, ≤1 year), `nextScheduledClose` (countdown; `due` between `closesAt` and the scheduler running), `formatCloseTime` (Europe/London), `formatCountdown`. |
| `servers.ts` | Multi-server support: `ServerDoc`/`UserDoc`, the server-code format (`SERVER_CODE_RE` = `^[1-9][0-9]{5}$`, `isServerCode`), `randomServerCode`/`claimServerCode` (generator with collision retry), `serverPaths(serverId)` (every Firestore path of a server), `SERVER_COLLECTIONS`, `resolveServer` (the landing decision: `?s=` → only membership → last-used → picker), `serverUiVisible` (two or more memberships) and `withServer` (adds `?s=` to an href). |
| `stocks.ts` | Stock ownership: `stockOfPlayer`, `resolveStock` (a stock id **or** an owner's uid), `isUnclaimed`, and invite codes (`claimCode`/`parseClaimCode`, `<serverId>-<stockId>`). See §12. |
| `bigScreen.ts` | Big Screen Mode (§15): `BigScreenSession`, bounds and `validateBigScreenPatch`, `liveSession` (on right now?), `planQuickTrade` (what one 😀/😡 tap does), `addToShort`/`planCover` (one short per stock, partial buy-backs), party codes, `recapBigScreen`/`bigScreenRecapText`. |
| `types.ts` | Every Firestore document shape (the data model). |

### 3.1 The AMM (`amm.ts`)

Each stock owns a pool with cash `C` and shares `S`:

```
price = C / S
k     = C × S          (invariant between trades)
```

**Buy** (`quoteBuy(pool, grossCash, feePct)`): the fee comes off the top, the
rest enters the pool.

```
fee       = grossCash × feePct
netToPool = grossCash − fee
C' = C + netToPool
S' = k / C'
shares_out = S − S'
```

**Sell** (`quoteSell(pool, shares, feePct)`): shares enter the pool, cash leaves,
fee is deducted from the payout.

```
S' = S + shares
C' = k / S'
grossCash = C − C'
netCash   = grossCash − grossCash × feePct
```

**Pool depth scales with wealth (§2.1 of the design).** A target pool is the
cash that makes a `targetTradeSize × avgNetWorth` buy move price by
`targetImpact`. Because a buy of `Δc` scales price by `(1 + Δc/C)²`:

```
Δc       = targetTradeSize × avgNetWorth
C_target = Δc / (√(1 + targetImpact) − 1)
```

- `listingPool` sizes a brand-new stock's pool to `C_target` at its listing price.
- `topUpPool` runs at weekly close: if a pool's cash is below target, it adds
  cash **and shares in the ratio that keeps price unchanged** (`ΔS = ΔC / price`).
  It never shrinks a pool.

### 3.2 Economy (`economy.ts`)

| Function | Formula / rule |
|---|---|
| `startingCash(joinWeek)` | `baseStartingCash + max(0, joinWeek−1) × weeklyAllowance` (newcomers catch up to founders' accumulated allowances). |
| `listingPrice(listedPrices, base)` | median of currently-listed prices, else `baseStockPrice` for the very first stocks. |
| `netWorth(cash, holdings, priceOf)` | `cash + Σ shares × spot price`. |
| `leaderboardScore(nw, startingCash, totalAllowances)` | `nw / (startingCash + totalAllowances)`. Everyone starts at 1.00. **CEO bonus is excluded from the denominator** but counts in net worth. |
| `weeklyGrowth(start, end, allowance)` | `(end − start − allowance) / start`. |
| `prizeSplit(n, splitPct)` | First `min(n, splitPct.length)` entries of `prizeSplitPct`, rescaled to sum to 1. |
| `weeklyPrizeWinners(candidates, pool, splitPct)` | Non-idle players with `netWorthStart > 0`, ranked by weekly growth; the top N share the whole pool by `prizeSplit`. The last winner absorbs float rounding so amounts sum to the pool. Empty → pool rolls over. Also drives the live "Prize now" column on `/leaderboard`. |
| `ceoBonus(sharesHeldByOthers, price, rate)` | `rate × sharesHeldByOthers × price`. |
| `isIdleSince(lastActiveAt, now, weeks)` | true when no activity for `idleThresholdWeeks`. |

Constants: `roundMoney` → 2dp; `SHARE_EPSILON = 1e-9`; `CASH_EPSILON = 1e-6`;
`NET_WORTH_HISTORY_MAX = 104` (≈ two years of weekly samples).

### 3.3 Short selling (`shorts.ts`)

Shorts are **synthetic** — nothing is borrowed from another player. The AMM is
the counterparty, so a short eats the same price impact and fees as a sell
followed by a buy.

- Opening = `quoteSell`: sell shares you don't own, receive cash now, price falls.
- Closing = `quoteCloseShort`: buy the shares back; price rises; the fee is added
  on top of the pool cash needed (`grossSpend = netToPool / (1 − feePct)`). Throws
  if the pool is too shallow to source the shares.
- `shortableCapital(cash, holdingsValue)` = `cash + holdingsValue`. Open-short
  paper gains are deliberately excluded so a short can't fund a bigger short.
- `shortBorrowFee(shares, price, feePct)` = `shares × price × feePct`, charged
  weekly at close.
- Realised P/L = `openProceeds − closeCost − borrowFeesPaid`.

### 3.4 Margin, forced liquidation and bankruptcy (`margin.ts`, `bankruptcy.ts`)

Debt can only come from open shorts. It's handled as **warn → margin call →
forced liquidation (last resort)**; nothing is settled behind the player's back.

`marginStatus(cash, openShorts, poolOf, cfg)`: `coverCost` = cash to buy back
every open short at today's pools (shorts on one stock are quoted together,
which on a CPMM equals closing them one after another; a pool too shallow to
buy back from counts as a call).

| Level | Rule |
|---|---|
| `ok` | `coverCost < shortWarnPct × cash` |
| `warn` | `shortWarnPct × cash ≤ coverCost ≤ cash` |
| `call` | `coverCost > cash`; `shortfall = coverCost − cash` (rounded up to the penny) |

`nextMarginFlags(prev, status, now)` is the state machine on the player doc:
ok → warn sets `marginWarnedAt` and warns once (bell + Discord) until back at
ok; entering `call` sets `marginCall {calledAt, deadline = +7 days, shortfall,
coverCost}` and announces it (bell, high-priority Discord, feed post "X has
been margin called…"); while called only `shortfall`/`coverCost` track prices
(moves under a penny aren't written); back to ok/warn clears it ("X cleared
their margin call"). Re-evaluated by `onStockTraded` (affected players with
shorts or flags: after every trade, short open/close and price move on a stock
they're short), and inside the weekly close after allowances, bonuses, borrow
fees and prizes.

`closeShort` no longer settles anything: an unaffordable cover fails with
`failed-precondition` and `details: {reason: "insufficientCash", shortfall,
cost, cash}`; the UI shows "Raise £Y to cover this short".

`planLiquidation(cash, holdings, shorts, poolOf, feePct)` picks the minimal
forced sale: holdings largest-value first, only until cash covers `coverCost`
(the last sale may be partial, solved exactly from the AMM with a penny of
headroom), same `quoteSell` and fee as a normal sell. The client uses it for
the "Sell enough to cover" preview too.

`settleDebt` (`bankruptcy.ts`) is the fallback when even selling everything
can't cover it: it liquidates all holdings, adds that to cash, then settles
creditors (for shorts there are none; the AMM was the counterparty). If the
raised cash covers the debt the debtor keeps the change; otherwise it's split
pro rata among creditors, the shortfall is their loss, and the debtor is
marked bankrupt (deactivated, stock still listed, reactivated at the next
close). Each sale reports its gross, fee and prices so the caller can record a
normal-looking trade. Pure — the caller applies pool/wallet effects.

Now only reached from a forced liquidation (no longer from `closeShort`).

---

## 4. Data model (`shared/src/types.ts` → Firestore)

Global collections (`registrations`, `admins`, `devlog`, `auditLog`, `users`, `servers`, `system`) are top-level. **Every other collection in this table lives under `servers/{code}/`** (e.g. `servers/482915/players/{uid}`); the paths below omit that prefix for brevity. `shared/src/servers.ts` `serverPaths(serverId)` is the one place paths are built. IDs and relationships:

| Collection | Doc id | Key fields |
|---|---|---|
| `servers/{code}` | 6-digit code | `ServerDoc`: `slug` (= id), `name` (editable; the code never changes), `status` (`active`/`archived`), `createdAt`, `closesAt` (denormalised copy of `meta/state.closesAt`, kept in the same transaction, so the scheduler finds due servers with one query), `hasDiscordWebhook` (the only thing the UI can see about the webhook), optional `maintenance`, optional `bigScreenEndsAt` (present only while a Big Screen session is on: copy of its `endsAt` for the scheduler), optional `migration {source:"legacy", status, completedAt}` on the migrated first server. Readable by that server's members and admins. |
| `servers/{code}/private/discord` | fixed | `{ webhookUrl }`. **Server-only**: no client can read it, even an admin. Written by `setDiscordWebhook`. |
| `users/{uid}` | auth uid | `{ serverIds }`: a lookup cache maintained by functions with `arrayUnion`/`arrayRemove`. Membership is *defined* by `servers/{code}/players/{uid}`; rules never trust this. Own doc readable. |
| `system/maintenance` | fixed | `{ enabled }`, the global kill switch (§11.4). Signed-in users read it (for the banner). |

Per-server collections:

| Collection | Doc id | Key fields |
|---|---|---|
| `config/global` | fixed | All of `GameConfig` (see §4.1). Readable by the server's members (and admins). |
| `content/global` | fixed | `SiteContent` { rules, changelog, updatedAt }. A new server starts with an empty `rules`, shown as the default rules until edited. |
| `meta/state` | fixed | `GameState`: `currentWeek` (from 1), `prizePool`, `weekFees`, `weekStartedAt`, `lastCloseAt`, `closesAt` (epoch ms the current week closes; admin-set via `setCloseTime`, advanced by whole weeks after each close at/after it; derived once from the old Sunday 20:00 UTC schedule and persisted by `closeScheduler`/`touch` if absent), `avgNetWorth` (set at each close and listing; the Discord "big trade" yardstick). |
| `meta/bigScreen` | fixed | `BigScreenSession` (§15): `active`, `sessionId`, `startedAt/By`, `endsAt`, `endedAt`/`endReason`, `shownStockIds`, `windowMinutes`, `cooldownSeconds`, `startPrices`, `recap` once ended, and `past` (when earlier parties ran, newest first, max 100; the feed needs it). Kept after it ends (the next start overwrites it); absent until the first party. |
| `players/{uid}` | auth uid | One per (user, server): the same person has a separate player, cash, stock, ticker and display name in each server they belong to. `displayName`, `cash`, `joinWeek`, `isActive`, `isIdle`, `lastActiveAt`, `createdAt`, `startingCash`, `totalAllowances`, `totalBonus`, `netWorthWeekStart`, optional `lastPostAt`, optional `lastQuickTradeAt` (Quick Trade cooldown), optional `bankruptAt`, optional `discordId` (snowflake, for @mentions; per server, so mentions only resolve in the server that sent them), optional `seenSnapshot` `{at, netWorth, rank, week}` written by `touch` each session, optional `marginWarnedAt` and `marginCall {calledAt, deadline, shortfall, coverCost}` (§3.4). |
| `stocks/{id}` | owner's uid, or a generated id | `ownerId` (**`string \| null`**: null = an unclaimed stock, §12). The id is the owner's uid for stocks listed at approval and a generated id for stocks listed unclaimed; it never changes, so after a claim `id !== ownerId`. **Never assume they are equal**: find a player's stock with `stockOfPlayer`/`findStock`. `price`, `poolCash`, `poolShares`, `k`, `listed`, `listPrice`, `listedAt`, `listedWeek`, `weekOpenPrice`/`weekHigh`/`weekLow`/`weekTradeCount`, optional `delistedAt`, `ticker` (unique within the server, 2–5 letters; absent on pre-ticker stocks until backfilled — always read via `assignTickers`/`tickerOf`), optional `tickerChangedAt`, `allTimeHigh`/`allTimeLow`, `athAnnouncedWeek`/`atlAnnouncedWeek` (all maintained by `priceTick`). Older stocks may still carry a stale `recentPrices` list; the next weekly close deletes it. `lastTrade {by, at, week}` is written by every trade/short/forced sale (`applyPool`) and is what `onStockTraded` keys on. |
| `holdings/{uid}_{stockId}` | composite | `uid`, `stockId`, `shares`, `updatedAt`, `costBasis` (average cost, fees included), `holdingSince` (first buy, reset by any sell). Flat (not nested) so "all holders of a stock" is one query. Pre-award holdings lack the last two until their next trade or close rebuilds them from trades (`legacyHoldingStats`). |
| `shorts/{id}` | auto | `ownerId/Name`, `stockId/Name`, `shares`, `status` (open/closed), `openPrice`, `openProceeds`, `openedAt`, `openWeek`, `borrowFeesPaid`, and on close `closePrice`/`closeCost`/`realisedPnl`/`closedAt`/`closeWeek`. |
| `trades/{id}` | auto | `traderId/Name`, `stockId/Name`, `side`, `cashAmount` (gross), `netCash` (wallet delta, negative for buys), `shares`, `fee`, `priceBefore/After`, `week`, `createdAt`, optional `linkedPostId`, optional `kind` (`openShort`/`closeShort`/`liquidation` = a forced sale, which counts as a sell for positions), optional `forced` (a short buy-back made by forced liquidation), optional `bigScreenSessionId` (made during that party) and `quick` (always `true` or `false` on party trades: made with Quick Trade or not), optional deprecated `recentPrices` (only on trades from before the feed sparkline was removed; no longer written). |
| `posts/{id}` | auto | `authorId/Name` ("system"/"Market" for system posts), `taggedStockId/Name`, `text`, `linkedTradeId`, `linkedTradeSummary`, `reactions` (type→uid[]), `reactionCount`, `system`, `week`, `createdAt`, optional `party {sessionId, event: "ipo" \| "recap"}` on a party's system posts (§15). |
| `photos/{stockId}` | the stock's id | `uid` (the stock id; the field name is historical), `dataUrl`, `updatedAt`. Separate from the stock doc so price ticks don't resend image bytes. |
| `devlog/{id}` | auto | **Global.** `DevlogEntry`: `title`, `body` (same markup as Rules), `date` (noon UTC of the shown day), `createdAt`, `updatedAt`. Readable by anyone signed in; kept by a reset. |
| `alerts/{id}` | auto | `PriceAlert`: `uid`, `stockId/Name`, `direction` (above/below), `price`, `discord`, `status` (active/triggered/cancelled), `createdAt`, `triggeredAt/Price`. Owner-only reads. |
| `notifications/{id}` | auto | `AppNotification`: `uid`, `kind` ("alert" / "margin" / "registration"), `title`, `body`, `stockId`, optional `link` (e.g. `/portfolio/#margin`), `createdAt`, `read`. Owner-only reads. |
| `discordOutbox/{id}` | auto | `DiscordOutboxItem`: `priority` (high/normal), `kind`, `message` (`DiscordMessage` with `{@uid}` tokens), `status` (pending → sent/queued/digested/failed/skipped). Server-only. |
| `discordState/rate` | fixed | `{ windowStart, sent }`: the hourly routine-post counter. Server-only. |
| `netWorthHistory/{uid}` | auth uid | `points[]` of `{week, t, v}`, one appended per weekly close, capped to 104. Kept as-is for older chart ranges. |
| `netWorthSeries/{uid}_{week}` | uid + week | `NetWorthSeries`: `uid`, `week`, `points[]` of `{t, v}`, `openSince`, `updatedAt`. A point whenever the player's net worth changes (written by `onStockTraded`; the close appends its final value). Coalesced per `netWorthTickMinutes` (the trailing point is overwritten inside the window), capped at 500 by thinning the older half. One doc per week, so closed weeks are never rewritten. Members can read (same as `netWorthHistory`). |
| `weeklyReports/week-NNNN` | zero-padded week | Full `WeeklyReport` payload + rendered `markdown`. |
| `registrations/{uid}` | auth uid | **Global.** `displayName`, `email`, `status` (pending/approved/rejected), `createdAt`, `decidedAt/By`, optional `claim {serverId, stockId}` (signed up through an unclaimed stock's invite link; a hint for the admin, removed at approval). One per account. Name uniqueness is no longer checked here: it is checked per server at approval. (Older docs still carry a `displayNameLower`.) |
| `admins/{uid}` | auth uid | **Global.** Existence = admin (of every server; there are no per-server admins). Created manually in the console. |
| `auditLog/{id}` | auto | **Global.** `actorId`, `action`, `targetId`, `details`, `createdAt`, and `serverId` on entries that concern one server. |

Reaction types: `like 👍`, `laugh 😂`, `wow 😮`, `down 👎`. Reactions are purely
social and never affect price.

### 4.1 Configuration (`config/global`)

Every tunable, with its default (`DEFAULT_CONFIG`) and validation bounds
(`CONFIG_BOUNDS`). The admin Config editor is generated from `CONFIG_BOUNDS`;
`updateConfig` validates patches with `validateConfigPatch` (rejects unknown
keys, non-numbers, out-of-range, non-integers). Most settings are numbers
(`NumberBound`); `prizeSplitPct` is a list (`ListBound`, `kind: "list"`): 1–10
non-negative numbers with a positive first entry, edited as comma-separated
text in the admin UI. `mergeConfig` falls back to the default for an invalid
stored list, and only reads known keys, so a stored doc may still carry the
retired `minHoursBetweenAutoCloses` (replaced by `closesAt` + `closeScheduler`);
the next `updateConfig` drops it.

| Key | Default | Meaning |
|---|---|---|
| `baseStartingCash` | 1000 | Founder starting cash. |
| `baseStockPrice` | 50 | Listing price for the very first stocks. |
| `weeklyAllowance` | 200 | Flat weekly cash per active player. |
| `tradingFeePct` | 0.015 | Fee per trade (funds the prize pool). |
| `bonusRate` | 0.01 | CEO bonus rate on value held by others. |
| `targetTradeSize` | 0.1 | Trade size (fraction of avg net worth) used to size pools. |
| `targetImpact` | 0.05 | Price move a target trade should cause. |
| `idleThresholdWeeks` | 4 | Weeks of inactivity before idle. |
| `flagMovePct` | 0.5 | Report flag: weekly stock move above this. |
| `flagOwnershipPct` | 0.5 | Report flag: one holder owning more than this share. |
| `flagCollusionMinTrades` | 3 | Report flag: back-and-forth trades each way. |
| `maxPostLength` | 500 | Max post characters. |
| `postCooldownSeconds` | 10 | Min seconds between a player's standalone posts (0 disables). |
| `maxShortExposurePct` | 0.5 | Max open-short value as a fraction of capital. |
| `shortWarnPct` | 0.8 | Margin warning once covering all your shorts costs this fraction of your cash (bounds 0–1); above 100% of cash is a margin call. |
| `shortBorrowFeePct` | 0.02 | Weekly borrow fee on each open short's value. |
| `prizeSplitPct` | [0.6, 0.25, 0.15] | Weekly prize split by growth rank; entries used are rescaled to sum to 1. |
| `tickerChangeCooldownHours` | 24 | Min hours between a player's own ticker changes (admins bypass). 0 disables. |
| `discordEnabled` | 1 | 1 = post to the webhook (if the secret is set), 0 = off (items are marked `skipped`). |
| `discordBigTradePct` | 0.4 | A trade/short at least this × `state.avgNetWorth` is posted. |
| `discordMaxPerHour` | 6 | Routine posts per clock hour; the rest are digested. 0 = digest all routine posts. |
| `recapAfterHours` | 48 | Hours without activity before `touch` returns a recap. |
| `maxActiveAlerts` | 10 | Active price alerts per player. |
| `netWorthTickMinutes` | 5 | Net-worth series: changes within this window overwrite the latest point instead of adding one (0 = a point per change). |

---

## 5. `functions/` — Cloud Functions (`functions/src/`)

Firebase Functions v2, region `europe-west2`, `maxInstances: 5`. Every function
is `onCall` (callable, checks `request.auth`; the mutating ones via `gameCall`) except the Firestore triggers and
the two scheduled functions (`discordDigest`, `closeScheduler`; Cloud Scheduler
gives 3 free jobs per billing account, don't add a third; both iterate servers instead of adding jobs). There is no public
HTTPS endpoint.

`common.ts` holds the shared infrastructure: region/instance limits, Admin SDK
init, `refs(serverId)` (typed refs for ONE server; `R.col(name)`/`R.doc(path)` for the rest) and `globalRefs`, `readConfig`/`readState`/`readWorld` (take the server's `R`), auth helpers (`requireAuth`, `isAdmin`, `requireAdmin`), `parseServerId` (validates `^[1-9][0-9]{5}$`), `requireServer(serverId, {mutating})` (exists, and active/not in maintenance for mutations), `requireMember(serverId, uid)` (has a player doc there), `gameCtx(req, {admin?, allowAdmin?, readOnly?})` (the standard preamble of every server-scoped callable: signed in, valid `serverId`, **authorise first** so a stranger can't probe which codes exist, then server active) and `gameCall(...)` (an `onCall` that refuses signed-in calls during maintenance mode), argument validators, and audit-log helpers (`auditEntry(..., serverId)`).

**Deployed surface (`index.ts`).** Every game callable takes a validated `serverId` (not repeated in the table). Reset, rename, delist, close and config only ever touch the named server. Errors a player can see never use the words "server" or "group".

| Function | File | Access | What it does |
|---|---|---|---|
| `register` | approval.ts | signed-in | **Global.** Request to join; writes a pending registration (one per account). No server, no name check, no funds. An optional `party` code (the TV's QR code) announces it in that party (§15). |
| `approvePlayer` `{uid, serverId}` | approval.ts | admin | The admin chooses the server. Atomically creates the Player (catch-up `startingCash` from *that server's* week), creates a listed Stock at that server's `listingPrice` with a default ticker unique *within the server*, sizes the pool via `listingPool` (that server's avg net worth incl. the newcomer), backfills legacy tickers, posts a system listing message there, adds the server to `users.serverIds`, audits. The display name must be unique within the server (case-insensitive; checked here, not at registration). Shares one code path (`placePlayer`) with `addPlayerToServer`. Both take an optional **`claimStockId`**: instead of listing a new stock the player takes over that unclaimed stock as it stands (id, price, pool, holders, ticker, photo) and plays under the stock's name; cash and everything else are as for any newcomer, with no back-paid CEO bonus. Without it, a name that matches an unclaimed stock is refused. |
| `addPlayerToServer` `{uid, serverId, displayName?}` | approval.ts | admin | Adds an already-approved user to another server (separate player, cash, stock, ticker; optional different display name). This is how the owner joins server 2. |
| `listUnclaimedStock` `{displayName, ticker?, photo?}` | unclaimed.ts | admin | Lists a stock with `ownerId: null` for someone without an account: usual listing price, pool sized from the average net worth (no newcomer), admin-chosen or default ticker, optional photo, listing post + Discord. Name unique among players and unclaimed stocks. |
| `unclaimStock` `{stockId \| uid}` | unclaimed.ts | admin | Detaches a stock from its player (someone leaving, or a wrong link): `ownerId` → null, stock stays listed, player deactivated, feed post, audit. Never automatic. |
| `createServer` `{name, closesAt, copyConfigFrom?}` | servers.ts | admin | Generates the 6-digit code (`claimServerCode`, a create-only batch write that retries with a new code on collision), copies `copyConfigFrom`'s config or `DEFAULT_CONFIG`, initialises state at week 1 with the supplied `closesAt`, an empty rules doc, no webhook. Returns the code. |
| `archiveServer` / `unarchiveServer` / `renameServer` | servers.ts | admin | Archived = read-only: every mutating callable rejects, the scheduler, digest and Discord skip it. Rename changes the display name only. |
| `setMaintenance` `{enabled}` | adminOps.ts | admin | Global kill switch (§11.4). Plain `onCall`, so it can always be switched off. |
| `setDiscordWebhook` `{serverId, url}` | discord.ts | admin | Validates a `discord.com/api/webhooks/` URL (or localhost inside the emulator), writes `servers/{id}/private/discord`, sets `hasDiscordWebhook`, audits. Never returns the URL. Empty `url` clears it. |
| `setTicker` | ticker.ts | player / admin | Change your own ticker (unique across all stocks, `tickerChangeCooldownHours`); admins may change anyone's (no cooldown, audited). Backfills legacy tickers; posts "X now trades as $NEW (was $OLD)". |
| `rejectPlayer` | approval.ts | admin | **Global.** Marks a registration rejected. |
| `trade` | trading.ts | player | Buy (spend cash, fee off the top) or sell (shares). Updates wallet + holding, applies the pool, adds fee to prize pool + week fees, writes the Trade and an optional linked Post. |
| `openShort` / `closeShort` | shorts.ts | player | Open/close a synthetic short; enforces the exposure cap; fee → prize pool. An unaffordable close fails with `failed-precondition` + `details.shortfall` (no settlement). |
| `startBigScreen` `{shownStockIds?, windowMinutes?, cooldownSeconds?, timeoutHours?}` / `updateBigScreen` / `endBigScreen` | bigScreen.ts | admin | Start, change live, or end a party (§15). Audited. |
| `quickTrade` `{stockId, direction: "up"\|"down", amount}` | bigScreen.ts | player | One 😀/😡 tap for £`amount`, only while a party is on: up buys back a short or buys, down sells or shorts. Cooldown per player. Returns `{tradeId, kind, shares, cash, priceAfter}`. |
| `createPost` / `toggleReaction` / `deletePost` | social.ts | player / player / admin | Standalone/tagged/trade-linked posts (cooldown + length limits), toggle a reaction, admin moderation (keeps text in the audit log). |
| `touch` | recap.ts | player | Once per page load: records activity, silently reactivates idle players (no back-pay), writes `seenSnapshot` (net worth + rank via `computeStandings`), returns the previous snapshot and, after `recapAfterHours`, a `Recap`. |
| `discordDeliver` | discord.ts | Firestore trigger | On `servers/{serverId}/discordOutbox/{id}` create: marks the item `skipped` if the server is archived, Discord is off, or **that server has no webhook (never another server's)**; `high` posts now; `normal` goes through `rateDecision` (hourly bucket in `discordState/rate`) or is `queued`. Resolves `{@uid}` tokens to `<@discordId>` at send time. |
| `discordDigest` / `sendDiscordDigest` | discord.ts | hourly schedule / admin | Posts a server's `queued` items as one digest (no pings), marks them `digested`. The hourly job loops over *active* servers, each to its own webhook and rate state; one failing server doesn't block the others. |
| `testDiscord` | discord.ts | admin | Posts a test message straight to that server's webhook and reports Discord's answer. |
| `setDiscordId` | discord.ts | player | Link/unlink your Discord user ID (17–20 digits, unique across players). |
| `createAlert` / `cancelAlert` | alerts.ts | player | Price alerts (`validateAlert`, capped at `maxActiveAlerts`). |
| `checkPriceAlerts` | alerts.ts | Firestore trigger | On `servers/{serverId}/stocks/{id}` update with a price change: fires due alerts once each (per-alert transaction), writes a notification, optionally queues a high-priority Discord @mention. |
| `markNotificationsRead` | alerts.ts | player | Marks some or all of your notifications read. |
| `onStockTraded` | netWorth.ts | Firestore trigger | On `servers/{serverId}/stocks/{id}` update **only when `lastTrade` changed** (every trade, short open/close and forced sale writes `lastTrade {by, at, week}`; weekly-close bookkeeping and ticker edits don't). Loads the affected players (holders of the stock, players short it, the trader) and what their net worth depends on, records a series point per player in its own transaction, then re-evaluates margin for those with open shorts or margin flags (`reevaluateMargin`, 1 read each, writes only on a transition). **Never writes `stocks/*`** (it would retrigger itself). See §5.2 for the read budget. |
| `updateConfig` | adminOps.ts | admin | Validates and merges a config patch; audits before/after. |
| `delistPlayer` | adminOps.ts | admin | Pays every holder out at the last price, unlists the stock, deactivates the account, system post, audit. |
| `runWeeklyClose` | adminOps.ts | admin | Manual close via `closeWeek` with an `expectedWeek` guard against double-clicks. Before `closesAt` it leaves `closesAt` unchanged. |
| `setCloseTime` | closeSchedule.ts | admin | Sets `meta/state.closesAt` (`closeTimeError`: ≥5 min ahead), audits before/after, posts "Week N now closes … UK time (was …)" to the feed and Discord. |
| `closeScheduler` | closeSchedule.ts | every minute | One query: `servers where status == "active" and closesAt <= now` (1 read when nothing is due). For each due server it calls `closeWeek(R, …)` (`trigger: "schedule"`, `expectedWeek` = the week it read); the transaction re-checks both, so overlapping ticks can't double-close, and other servers are never touched. Persists a legacy-derived `closesAt` if missing. Then a **collection-group** query `players where marginCall.deadline <= now` (1 read when empty; needs the collection-group index override) spanning every server → `forceLiquidate` each in its own server, one transaction per player, skipping archived servers (and the legacy top-level `players`). First, one more query (`servers where bigScreenEndsAt <= now`) ends parties that have run out (`endOverdueParties`). `retryCount: 0`. ≈3 reads/minute when idle, independent of the number of servers. |
| `setStockPhoto` | photo.ts | player / admin | Set/remove your own avatar (validated); admins may only remove others'. |
| `renamePlayer` | rename.ts | admin | Renames the player and stock **in that server only** (the account-wide registration is untouched), unique within the server, then rewrites denormalised names across that server's past trades/posts via a bulkWriter. |
| `updateContent` | content.ts | admin | Patches the Rules markdown on the server's `content/global` (the legacy `changelog` field is still accepted but no longer edited in the UI). |
| `saveDevlogEntry` / `deleteDevlogEntry` | content.ts | admin (global) | Create/edit (pass `id`) or delete a dev diary entry (`validateDevlogEntry`); deletes keep the text in the audit log. |
| `importDevlog` | content.ts | admin | Splits the built-in `DEFAULT_CHANGELOG` (one entry per `# ` heading, optional `Date:` line) into `devlog` entries; skips titles that already exist. |
| `resetGame` | reset.ts | admin | Wipe ONE server to day one (see §9 and the README). Keeps the server doc, config and webhook. Wiped players are removed from `users.serverIds`; registrations are re-queued only for people who now belong to no server. Not a single transaction. |

### 5.1 Weekly close ordering (`weeklyClose.ts`)

`closeWeek` runs as one Firestore transaction so balances are never half-updated
and trades can't interleave. Order (design §6):

0. **Party** — if a Big Screen session is on, `closeWeek` ends it first (own transaction, recap dated in the closing week) and the close re-checks, so a week never closes mid-party.
0. **Guards** — `expectedWeek` match (admin: error; scheduler: quiet skip) and, for the scheduler, `now ≥ closesAt` (re-read inside the transaction). The next `closesAt` is `advanceClosesAt(closesAt, now)` when closing at/after it, else unchanged.
1. **Idle flagging** — mark players idle per `idleThresholdWeeks`.
2. **Snapshot** all balances.
3. **Weekly allowance** to active non-idle players.
4. **CEO bonus** = `bonusRate × shares held by others × price`.
5. **Short borrow fees** charged to each open short's owner into the prize pool.
6. **Pool top-up** to target depth at the new average net worth (price unchanged).
7. **Leaderboard + winners** = `weeklyPrizeWinners`: the top `min(eligible, prizeSplitPct.length)` by `weeklyGrowth` among non-idle players with a positive start-of-week net worth.
8. **Split the entire prize pool** among the winners by the rescaled `prizeSplitPct`, reset to 0 (rolls over if nobody is eligible). Stored as `highlights.winners[]` (`playerId`, `name`, `growth`, `prizeAmount`); `CloseResult` returns the same `winners` plus `prize` (total paid).
8b. **Margin** re-evaluated for players with shorts or flags, on the post-payout cash and topped-up pools (calls can clear here; announcements dated into the new week).
9. **Build and store the WeeklyReport** (money, prices, health, activity, highlights, flags, markdown).
10. **Writes**: updated players (incl. next week's `netWorthWeekStart`), append a net-worth history point, **reactivate bankrupt players**, reset stock weekly stats, advance `meta/state` to `week + 1` (`prizePool = remaining + borrowFeesCollected`, next `closesAt`), update each short's `borrowFeesPaid`, post a "Week N closed" system message, audit.

### 5.2 Trigger read budget (`onStockTraded`)

Per trade, with H = holders of the traded stock, S = open shorts in the
market, A = affected players (H ∪ short-sellers of it ∪ the trader), ΣA = their
holdings, R = other stocks they hold or are short:

```
reads  = 1 (config) + H + S + A + ΣA + R      load (each query costs ≥ 1)
       + A                                    series transactions
       + M                                    margin re-checks (M = affected with shorts/flags)
writes ≤ A + M                                one series doc each; a player doc only on a margin transition
```

Open shorts are found with one `status == open` query over all shorts (a
handful at friend scale) instead of a `shorts(stockId+status)` index: that one
query also gives every affected player's liability, so no extra index is needed.

At friend-group scale that's ~25–60 reads per trade in practice (e.g. 15
players, 3 holdings each, the stock held by 5: 1+5+3+6+18+10+6 ≈ 49). The
theoretical worst case — 20 players who all hold the traded stock and 5
stocks each — is ≈ 1+20+5+20+100+19+20 ≈ 185. Each run logs its actual
`reads`/`writes`, e.g. `onStockTraded {"affected":3,"reads":13,"writes":3}` in
the emulator output. 100 trades a day ≈ 5k reads — well inside the 50k/day
free quota. The weekly close appends its point blind (`arrayUnion`, no read).

Report flags (`computeFlags`): `bigMove` (weekly move beyond `flagMovePct`),
concentration (one holder beyond `flagOwnershipPct`, ignoring dust), and
collusion (two players trading each other beyond `flagCollusionMinTrades`).

---

## 6. `web/` — frontend (`web/src/`)

Next.js 16 App Router, React 19, static export for GitHub Pages. It reads
Firestore live and writes only through callable functions.

**`lib/`**
- `firebase.ts` — lazy client init from `NEXT_PUBLIC_*` env, optional emulator
  connect, `firebaseConfigured` flag; never initialises during the static
  prerender.
- `api.ts` — typed `httpsCallable` wrappers for every function + `errorMessage`.
- `hooks.ts` — `useDoc` / `useQuery` live `onSnapshot` subscriptions.
- `format.ts` — `gbp`, `pct`, `shares`, `ago`, `changeClass`, `stockHref`.
- `netWorth.ts` — `useNetWorthPoints(uid, live)`: `netWorthHistory` + the last 8 weeks of `netWorthSeries` + the live value, for the Portfolio and Player-tab charts only.
- `passwordReset.ts` — `sendPasswordReset(email)` (Firebase `sendPasswordResetEmail`, default template/sender, continue URL back to the site, retried without it if the domain isn't authorised) and `resetResultForError` (unknown/disabled accounts look like success; rate limits get a friendly message). Used by `SignIn` ("Forgot password?") and the account menu ("Change password", email/password accounts only, sends to your own address so no re-auth is needed).

**Context & chrome**
- `components/ServerProvider.tsx` — the outer provider: auth, `registrations/{uid}`, `admins/{uid}`, `users/{uid}` (the memberships), and `useServer()`: resolves the current server with `resolveServer` (`?s=` → the only membership → this device's last-used server → picker), exposes `serverId`, `serverParam` (what goes in `?s=`: null for single-membership users, so no link carries it), `showServerUi` (two or more memberships) and `switchServer`.
- `components/GameRoot.tsx` — mounts `<GameProvider key={serverId}>` + `Shell`, so a server change **unmounts the whole game tree**: every subscription is torn down and re-created and no cached state from one server can render under another.
- `components/GameProvider.tsx` — the data backbone for ONE server (`serverId` prop, all paths via `serverPaths`/`usePaths()`). Tracks the player's membership in that server; when a member, live-subscribes to
  stocks, players, holdings, photos, the user's open shorts, state and config;
  derives `PlayerView` (net worth, holdings value, score); calls `api.touch()`
  once per session. `useGame()` exposes it all.
- `components/Shell.tsx` — gatekeeping: not configured → setup notice; signed
  out → `SignIn`; two or more memberships and no server chosen → `ServerPicker`; no membership → `Registration` (or, for the admin with no server yet, just the Admin page); otherwise the chrome + page. The server name in the top bar, and the banner for an ended (archived) game, are the only chrome that mentions a server, and the name shows only for people in two or more.
  Nav: Feed, Market, Portfolio, Leaderboard, Reports (+ Admin). The sticky
  `.chrome` holds the top bar and the `MarketStrip`. At ≤600px the top nav is
  hidden and a fixed bottom tab bar (`.tabbar`, icons in `NavIcons.tsx`,
  safe-area aware) takes over; both navs are rendered and CSS picks one.
  The tab bar's footprint is the `--tabbar-space` CSS variable (0 on desktop,
  `--tabbar-h + env(safe-area-inset-bottom)` on phones); `.page` reserves it
  as bottom padding in its single base rule. Don't add a separate
  media-query `.page { padding-bottom }` override above the base rule: the
  base `padding` shorthand wins and the tab bar covers the end of the page.
- `components/MarketStrip.tsx` — on every page: close countdown
  (`nextScheduledClose(now, state)` from `state.closesAt`, ticking via
  `useNow`; "closing now…" for the up-to-a-minute gap before the scheduler runs) + the current top weekly grower
  (`lib/standings.ts` `liveContenders`, shared with `/leaderboard`), then a
  scrolling ticker tape of every listed stock (ticker, price, ▲/▼ week change,
  flashes on live price moves). The tape pauses on hover/focus; under reduced
  motion it is a static swipeable row. At ≤600px the tape has the strip to
  itself: the countdown (`CloseTimer`) is under the prize pool on the Feed and
  in the account menu, and the leader is on `/leaderboard`.
- **Tables on phones** never scroll sideways: columns marked `.wide-only` are
  hidden at ≤600px and their values repeated as `.cell-sub` lines under the
  cells that stay (`.phone-only` is the inline equivalent). Used by Market,
  Leaderboard and Portfolio. `.table-wrap` must stay `position: relative`:
  without it an absolutely positioned `.sr-only` label in a wide table escapes
  the scroll box, widens the whole page and stretches the tab bar off-screen.
- `components/ServerLink.tsx` — the only way the app links to its own pages: a `Link` wrapper that adds `?s=` via `serverHref()` (`lib/format.ts`) only when `serverParam` is set, plus `useServerHref`/`useServerRouter` for programmatic navigation. `web/test/hrefs.test.ts` fails if anything else uses `next/link` or `useRouter`, builds `?s=` by hand, or names a game collection without `serverPaths`.
- `components/AccountMenu.tsx` — avatar dropdown in the top bar (after
  easyui's origin-dropdown): name/email, cash, net worth, week, then My stock,
  Rules, Dev diary (with a dot on the avatar and menu item while the latest
  entry is unread on this device), Preferences (theme Auto/Light/Dark as `menuitemradio`,
  Sounds as `menuitemcheckbox`), Change password (emails a reset link; toast
  confirms), and Sign out. While margin called, a red "Margin call: raise £Y"
  item at the top links to `/portfolio/#margin`. This is where future account
  options should go. A **Switch server** section (radio items; current one marked) appears only with two or more memberships. Full menu-button keyboard support (arrows, Home/End, Esc
  returns focus, Tab closes).
- **Session + moments.** `GameProvider` keeps `touch`'s `recap` and `previousSession` in sessionStorage (all per-server client storage keys are namespaced by server id in `lib/serverStore.ts` `storageKey`: recap, previous session, `fsm:resultsSeen:<server>:<uid>`, the view-as-player flag; theme, sound and the dev diary "unread" marker stay global) (a reload's second touch would only see this session). `RecapCard` sits at the top of `<main>` until dismissed. `Moments` shows `ResultsModal` for the latest close if it happened since your previous session and this device hasn't shown it (`fsm:resultsSeen:<uid>`), and fires confetti + a banner when your rank becomes 1 (compared with your last session, then live; it waits 2s after `marketReady` so load-order flicker can't trigger it). `NotificationBell` (top bar) lists your notifications and toasts new ones.
- **Preferences** (`lib/prefs.ts`) are per-device in localStorage, never in
  Firestore. Theme sets `<html data-theme>`; `THEME_BOOT_SCRIPT` (inlined in
  the layout `<head>`) applies it before first paint, and `ClientEffects`
  follows the OS while set to Auto. The light palette is the
  `:root[data-theme="light"]` block in `globals.css` — use the variables
  (`--on-accent`, `--banner-bg`, `--shadow`, `color-mix(...)` for tints), never
  hard-coded colours. Sounds (`lib/sound.ts`) are synthesised with Web Audio,
  **off by default**, and played on trades, shorts and reactions.
- **PWA** — `app/manifest.ts` (basePath-aware), icons in `public/icons/` +
  `app/apple-icon.png` (regenerate with `node scripts/generate-icons.mjs`), and
  `public/sw.js` (cache-first for hashed `/_next/static/`, network-first for
  pages, ignores cross-origin Firebase traffic). `ClientEffects` registers it
  in production builds only. Bump `VERSION` in `sw.js` to drop old caches (now `v2`, for the server release). The manifest `start_url` stays `/`.

**Routes (`app/`)**
| Path | Screen |
|---|---|
| `/` | Feed: prize-pool pill, post composer, chronological feed of the current server. With several memberships and no `?s=`/last-used server it is the **server picker** instead (the Shell shows the picker on every route in that case). |
| `/market` | Sortable table of listed stocks (price, week change, trades, your holdings, tickers), median price. |
| `/stock?id=` | Profile header (avatar, ticker, price, week stats, pool depth, all-time high/low) with two tabs (`&tab=player` selects the second; `profileHref`). **Stock**: price chart, `TradePanel`, `ShortPanel`, `AlertPanel`, "Your stock" (`TickerEditor` + `PhotoEditor`, own only), holders, scoped feed. **Player** (`PlayerProfile`): stats, badges, net worth, best/worst calls, weekly results, recent trades, and `DiscordLink` on your own. |
| `/portfolio` | Margin-call banner, cash/holdings/net worth/score, net-worth chart, per-holding avg cost + unrealised P/L, Margin (`#margin`: cover cost vs cash, deadline, "Raise £Y" with "Sell enough to cover" and per-holding sells), open shorts (live P/L), CEO-bonus summary, recent trades. |
| `/leaderboard` | Ranked by score (idle greyed and unranked), live prize positions + projected "Prize now" share per player. |
| `/reports` + `/report?id=` | Weekly report list + single report (rendered markdown). |
| `/rules` | Editable `content/global.rules`, rendered with `SimpleMarkdown`. Reached from the account menu. |
| `/quick/` | Quick Trade (§15), only useful while a party is on; otherwise it shows the last party's recap or says there isn't one. |
| `/bigscreen/` | The TV (§15). Admin only, no site chrome. |
| `/changelog` + `/changelog?id=` | The Dev diary: list of `devlog` entries, and a single entry with older/newer links. Reached from the account menu. |
| `/admin` | Global: Maintenance mode, **Servers** (create with name + first close time + an explicit "default settings"/"copy from <server>" choice, shows the generated code; rename; archive/unarchive; set Discord webhook, shown only as set/not set), Pending sign-ups (a **server dropdown** per row), **Add an existing user to a server**, Dev diary. Then a **server selector** that scopes everything below it: Players (+rename), Weekly close (close-time picker + close now), Discord, Config editor, Rules editor, Delist, Audit log (this server's entries), Reset (type-RESET gate), and View as player. |

**Components:** `Feed`, `TradePanel` (live AMM preview using the shared quote
functions), `ShortPanel`, `PostComposer`, `PhotoEditor` (client-side resize),
`Avatar`, `LineChart` / `PriceChart`, `BarChart`, `DonutChart` + `Gauge`,
`StatCard` + `Sparkline`, `AnimatedNumber`, `SlidePagination`, `AccountMenu`,
`SimpleMarkdown`, `SignIn` (email/password + Google, "Forgot password?"), `Registration`,
`MarginPrompt` (`useMyMargin`, `MarginCallBanner`, `RaiseCash`).

**Where the charts are used**
| Screen | Visual |
|---|---|
| Top bar | Cash / net worth as `AnimatedNumber` (counts to new values, flashes green/red). |
| `/portfolio` | `StatCard` row (net worth has a sparkline from `useNetWorthPoints`: weekly history + per-change series + live); "Where your money is" `DonutChart` (cash + each holding; shorts deliberately excluded); net-worth `LineChart`; per-holding `LineChart` with cost basis. |
| `/stock` | Price `LineChart`; "Who owns X" `DonutChart` when 2+ players hold it (single holder falls back to a list); `ShortPanel` `Gauge` of short exposure vs. limit, with a lighter preview segment for the short you're typing. |
| `/reports` | Market index `LineChart` (each close's `prices.index` + a live value = mean(price ÷ listPrice) × 100); "Money flow" grouped `BarChart` of allowances / CEO bonuses / fees for the last 12 weeks, with legend toggles. Both come from the reports already loaded for the list — no extra reads. |

`useTweened` (`lib/hooks.ts`) is the shared rAF tween behind the bars, donut
arcs, gauge and animated numbers.

**Admin "View as player".** `GameProvider` exposes `isAdmin` (show admin UI),
`isRealAdmin` (has an `admins/{uid}` doc) and `previewingAsPlayer` /
`setPreviewAsPlayer`. While previewing, `isAdmin` is false everywhere, so the
Admin nav link, post delete, admin photo removal and the Admin page disappear;
an admin with no player account sees the registration screen a new signup
would. It's remembered in `sessionStorage` for the tab. Toggle it from the
Admin page button or the account menu; a banner offers "Exit player view".
**UI only:** the server still treats them as an admin. New admin-only UI must
check `isAdmin`, never `isRealAdmin`, or it will leak into the preview.

**URLs.** Every route takes `?s=<code>` (e.g. `/market/?s=482915`), like the existing `?id=`. Path-style URLs (`/<name>/market`) were rejected: the segment is chosen at runtime, so no page can be prerendered under a static export on GitHub Pages. Players with a single membership never see `?s=` (`serverHref` omits it, the server resolves silently from their only membership, and a stray `?s=` for a server they're not in is ignored). `?s=` is not a secret and not access control.

**UI conventions.** No UI framework, no Tailwind, no animation library: all
styling is plain CSS in `app/globals.css` using the `--bg/--panel/--accent/--up/--down`
variables, and motion is CSS transitions or `requestAnimationFrame`. The
interactive pieces are hand-ported from [easyui](https://easyui.site/components)
(which uses Tailwind + framer-motion) rather than installed. Every animation
respects `prefers-reduced-motion`.

- **`LineChart`** (`components/LineChart.tsx`, maths in `lib/chart.ts`) — the
  interactive area chart used for price, net worth and per-holding value.
  Range pills (only those shorter than the data, plus All), a header showing
  the hovered value and % change over the range, scrub crosshair + tooltip
  (mouse, horizontal touch drag, or arrow keys), left-to-right reveal, and an
  interruptible morph when the range changes or a live trade arrives (every
  range is resampled to 160 points so shapes interpolate 1:1). `step` draws a
  step line; `baseline` draws a dashed reference (cost basis). The SVG is
  absolutely positioned inside a measured container so it never props a grid
  cell open on resize.
- **Feed pagination** (`components/Feed.tsx`, `SlidePagination.tsx`,
  `lib/pagination.ts`) — 15 items per page on the Feed, 10 on a stock page.
  Trades and posts are two newest-first Firestore queries merged on the
  client, so there's no cheap total count. Each query loads the current page
  plus one page of lookahead; only the merged prefix newer than the oldest
  item of any truncated query is treated as complete (`feedCutoff`), and the
  query holding that cutoff back is extended. Limits only grow, so paging back
  costs no extra reads. A trailing "…" means older pages exist that haven't
  been loaded yet.
- **`useSlideIndicator`** (`lib/hooks.ts`) — measures the active child and
  slides a highlight under it; shared by the chart range pills and the pager.

---

## 7. Security & Firestore rules

- `firestore.rules`: **all client writes denied** (`if false`). Game data is under `servers/{serverId}/...` and gated by helpers that take the server id from the path: `memberOf(serverId)` = `exists(servers/$(serverId)/players/$(uid))` and `isAdmin()` (an `admins/{uid}` doc exists). Members read their own server's game collections, `config` and `content` (no longer readable by every signed-in user); admins read any server. `servers/{id}` itself is readable by its members and admins (so the name can show); `users/{uid}` only by its owner; `alerts` and `notifications` only where `uid == auth.uid`; `registrations` by their owner and admins; `auditLog` by admins; `devlog` and `system` by any signed-in user. `private/*`, `discordOutbox` and `discordState` match nothing and fall into the deny-all, as do the **legacy top-level game collections** (the migration's rollback copy). Rules never read `users/{uid}`. Each `exists()` is a billed read (cached within a request), so it's one extra read per query the client opens.
- Password reset never reveals whether an email is registered (same message
  either way; `auth/user-not-found` is treated as success).
- Each server's Discord webhook URL is stored in the server-only document `servers/{id}/private/discord` (never a Functions secret, which don't scale to many servers), validated to be a `discord.com/api/webhooks/` URL (or localhost inside the emulator). Clients can never read it; the UI only learns `hasDiscordWebhook`. There is no fallback to another server's webhook.
- `firestore.indexes.json`: composite indexes are defined per collection *id*, so the existing ones for `trades`, `posts`, `shorts`, `netWorthSeries`, `alerts` and `notifications` apply to those collections under every `servers/{id}` unchanged; `registrations(status+createdAt)` stays top-level. Added: `servers(status+closesAt)` (the scheduler), `auditLog(serverId+createdAt desc)` (the Admin page's per-server audit view), and a field override giving `players.marginCall.deadline` a **collection-group** index (the margin sweep across servers). New indexes take a few minutes to build after a deploy.
- There are no public HTTPS endpoints: everything is a callable (auth checked)
  or a trigger/scheduled function (v2 scheduled functions are private Cloud
  Run services invoked only by Cloud Scheduler).

---

## 8. Infrastructure, build & tests

- **`firebase.json`** — Firestore rules/indexes; functions source `functions`,
  Node 22, predeploy `npm run build`; emulator ports: auth 9099, functions 5001,
  firestore 8180, UI on.
- **`functions/build.mjs`** — esbuild bundles `src/index.ts` and the `@fsm/shared`
  workspace into a single CJS `lib/index.js`, externalising firebase-admin /
  firebase-functions. `shared/` never needs publishing.
- **GitHub Actions**
  - `deploy-pages.yml` (push to `main` / PR / dispatch): a `test` job (Node 22 +
    Java 21 for the Firestore emulator) runs typecheck + unit + integration; a
    `build` job does the Next static export with `NEXT_PUBLIC_BASE_PATH=/<repo>`
    + Firebase vars and adds `.nojekyll`; a `deploy` job publishes to Pages.
  - (The old `weekly-close.yml` GitHub cron is gone: it was best-effort and ran
    hours late. The close is now `closeScheduler` + `meta/state.closesAt`.)
- **Root scripts:** `build`, `typecheck`, `test` / `test:unit`
  (`vitest.unit.config.mts`: `shared/test/` and `web/test/`) / `test:integration` (build
  functions → `firebase emulators:exec --project demo-fsm`
  `vitest.integration.config.mts`), `dev:web`, `emulators`, `deploy:backend`.
- **Tests**
  - **Unit** (`shared/test/`, `web/test/`): server codes (format, generator, collision retry), `serverPaths`, `resolveServer`/`serverUiVisible`/`withServer`, the migration script's parity with `shared/`; **concealment** render tests (`web/test/concealment.test.tsx`: a single-membership player's pages contain no server name/switcher/picker/`?s=` and never say "server" or "group"; a multi-membership user sees them) and the **href scan** (`web/test/hrefs.test.ts`). Plus the original: AMM maths vs the design doc, pool sizing/top-up,
    starting cash, median listing, scoring, weekly growth, CEO bonus, idle rule,
    config validation, shorts, bankruptcy, positions, report markdown.
  - **Integration** (`functions/test/`): calls the real functions in the
    emulators as signed-in users — onboarding/approval, security rules, trading
    & fees, posts/reactions/moderation, shorts + borrow fees, weekly close,
    `setCloseTime` + the scheduler (ticked via `tickScheduler()`, which POSTs
    to the emulator's function route since the emulator has no Cloud
    Scheduler), net-worth series (trigger targeting, coalescing, no loop),
    margin (warn once, call lifecycle, forced and bankrupt liquidation,
    report), maintenance mode, multi-server (`servers.test.ts`: createServer, isolation by rules and functions, the same user in two servers, per-server names/tickers, approval into a chosen server, `addPlayerToServer`, archive, the scheduler closing only the due server, the margin sweep across servers), Discord per-server webhooks (`discord.test.ts`), the legacy migration (`migration.test.ts`), password reset (imports the web app's `passwordReset.ts` and
    drives the Auth emulator's reset flow), admin ops, photos, reset. Always uses the `demo-fsm` project on
    `127.0.0.1` and wipes the emulator before each test. `helpers.ts` makes `setupPlayers` create a server and approve into it; game paths passed to `getDoc`/`listDocs`/`patchDoc`/`clientRead` are scoped to that server automatically, and server-scoped callables get its `serverId`, unless a test passes one (isolation tests do; pass `null` to address the legacy top-level layout). Tests that move the close time use `setClosesAt` (it must update both `meta/state` and the server doc).

Local dev needs **Node 22+** and **Java 21+** (for the Firestore emulator). See
the README for the full setup, deploy steps and the list of required GitHub
variables/secrets.

---

## 9. Divergence from the original design document

The build implements the original design faithfully and then extends it. When
reasoning about the project, treat the items below as **in scope and shipped**,
not as ideas.

### 9.1 Faithful to the design
Constant-product AMM and all its formulas; fee → prize pool; pool depth scaling
and weekly top-up (§2.1); starting-cash catch-up (§4.1); median listing price
(§4.2); admin approval flow (§4.3); idle handling and the relative-growth
leaderboard (§5); weekly close ordering and the stored weekly report (§6);
chronological feed with trade-linked posts and social reactions (§7); the
Next.js + Firebase + Cloud Functions + GitHub Pages/Actions stack (§8); and the
full configurable-parameter set (§9).

### 9.2 Added beyond the design
| Feature | Where | Notes |
|---|---|---|
| **Short selling** | `shared/shorts.ts`, `functions/shorts.ts`, `ShortPanel` | Synthetic shorts against the AMM, capped at `maxShortExposurePct` of capital, weekly `shortBorrowFeePct` into the prize pool. Labelled SHORT/COVER in the feed. |
| **Margin calls + forced liquidation** | `shared/margin.ts`, `functions/margin.ts`, `MarginPrompt` (banner, "Raise £Y" prompt), Portfolio → Margin, account menu | Warn at `shortWarnPct` of cash (once), margin call above cash with a 7-day deadline (bell, Discord high, feed post, banner), resolved by selling/covering or by prices moving. After the deadline `closeScheduler` force-sells the minimum (largest holding first) and covers the shorts: FORCED SALE trades, feed post, notification, Discord, audit and a "Forced liquidations" report section. |
| **Bankruptcy settlement** | `shared/bankruptcy.ts`, `functions/bankruptcy.ts` | Liquidate all holdings → pay creditors pro-rata → deactivate if short. Only the last resort of a forced liquidation, when selling everything can't cover the shorts (no longer reached from `closeShort`). Bankrupt players reactivate at the next close. |
| **Stock photos / avatars** | `shared/photo.ts`, `functions/photo.ts`, `PhotoEditor` | 256px data-URL avatars with server-side magic-byte validation, stored in `photos/{uid}` so price ticks don't resend bytes. |
| **Admin rename** | `functions/rename.ts` | Renames a player (in one server) and rewrites denormalised names across that server's past trades/posts. |
| **Full reset** | `functions/reset.ts` | Wipe ONE server to day one, preserving accounts/admins/the server/config/webhook/audit; re-queues players as pending (unless they are also in another server). |
| **Net-worth history + charts** | `netWorthHistory/{uid}`, `netWorthSeries/{uid}_{week}`, `shared/netWorthSeries.ts`, `functions/netWorth.ts`, `lib/netWorth.ts`, `LineChart` | Weekly per-player samples (capped 104) plus a point per net-worth change (coalesced per `netWorthTickMinutes`, ≤500 per week doc). The client merges both (`mergeNetWorthPoints`) and the live value; only `/portfolio` and the Player tab subscribe, to the last 8 weeks. |
| **Editable Rules** | `shared/content.ts`, `functions/content.ts`, `/rules` | Admin-editable `content/global`, rendered with `SimpleMarkdown`. |
| **Dev diary** (was the change log) | `devlog/{id}`, `lib/devlog.ts`, `/changelog` (+ `?id=`), Admin → Dev diary | One entry per update (`DevlogEntry`: title, body, date). The page lists entries newest first (with a "New" badge for entries since your last visit, per device) and opens each on its own with older/newer links. Until any entry exists it shows the old `content.changelog` split by `# ` headings. |
| **Audit log** | `auditLog/{id}`, Admin page | Every admin action records actor/target/details. |
| **Post cooldown / spam guard** | `functions/social.ts`, `postCooldownSeconds` | Minimum seconds between a player's standalone posts. |
| **Double-close protection** | `adminOps.ts`, `closeSchedule.ts` | Manual close and every scheduler tick carry the week number they saw; `closeWeek` re-checks it (and `closesAt`) inside its transaction. |
| **Admin-set close time + per-minute scheduler** | `shared/schedule.ts`, `functions/closeSchedule.ts`, Admin → Weekly close | `meta/state.closesAt` is the exact close instant (datetime picker in the browser's timezone, echoed in UK time). `closeScheduler` closes within a minute of it and moves it on 7 days. Replaced the GitHub Actions cron and `minHoursBetweenAutoCloses`. |
| **Tickers** | `shared/ticker.ts`, `functions/ticker.ts`, `TickerEditor` | Players pick a unique 2–5 letter ticker; default from their name at listing. Shown on the market, stock page, feed trade cards and the tape. |
| **Close countdown + ticker tape** | `shared/schedule.ts`, `MarketStrip` | On every page under the top bar; on phones the countdown is on the Feed and in the account menu instead. |
| **Preferences: theme + sound** | `lib/prefs.ts`, `lib/sound.ts`, `AccountMenu` | Light/dark/auto theme; optional UI sounds (off by default). |
| **Mobile tab bar + installable PWA** | `Shell`, `app/manifest.ts`, `public/sw.js` | Bottom tabs on phones; Add to Home Screen. |
| **Feed polish** | `Feed.tsx` | Trade cards show ticker and £ / % price delta with ▲/▼ (the per-trade sparkline was removed); forced trades get a solid-red FORCED SALE / FORCED COVER badge and card; names link to profiles; reactions bounce and their counts roll when they change live. |
| **Discord webhook** | `shared/discord.ts`, `functions/discord.ts`, `marketEvents.ts`, `DiscordLink`, Admin → Servers / Discord | Per-server outbox + Firestore trigger, hourly rate limit + digest, @mentions for linked players (the link is per server). One webhook per server in the server-only doc `servers/{id}/private/discord`, set with `setDiscordWebhook`; the old `DISCORD_WEBHOOK_URL` secret is retired. No webhook = items are `skipped`; never any fallback to another server. Slash commands are a possible next step (HTTP interactions endpoint). |
| **Multiple servers** | `shared/servers.ts`, `functions/servers.ts` + every function, `ServerProvider`/`GameRoot`/`ServerLink`/`ServerPicker`, `firestore.rules`, Admin → Servers | Independent games for separate friend groups on one site (§11). Admin-created, code-addressed (`?s=`), per-server players/stocks/state/config/Discord; one login across servers; invisible to single-server players. |
| **Maintenance mode** | `functions/common.ts` (`gameCall`), `setMaintenance`, Admin, `Shell` banner | Global kill switch (§11.4) used to run the migration with nothing writing. |
| **Legacy migration scripts** | `scripts/migrate-to-servers.mjs`, `scripts/delete-legacy.mjs` | Copy-never-move migration of the original single-game data into the first server, with backup, verification and a rollback copy (§11.5). |
| **Weekly awards + badges** | `shared/awards.ts`, `weeklyClose.ts` | Stored on `report.highlights.awards`; shown in the report, results screen, close post and as profile badges. |
| **Recap** | `functions/recap.ts`, `RecapCard` | "While you were away" after `recapAfterHours`. |
| **Moments** | `Moments`, `ResultsModal`, `lib/confetti.ts` | Results screen once per close; confetti + banner for winning the week or taking #1. |
| **Price alerts + notifications** | `functions/alerts.ts`, `AlertPanel`, `NotificationBell` | In-app (bell + toast) and optional Discord. |
| **Player profiles** | `PlayerProfile` (Player tab on `/stock`) | Stats, badges, net-worth chart, best/worst calls, weekly results, recent trades, Discord link. |
| **Password reset** | `lib/passwordReset.ts`, `SignIn`, `AccountMenu` | "Forgot password?" and "Change password" send Firebase's default reset email; neutral wording so registered emails can't be discovered. Needs the site's domain in Firebase Auth's authorised domains for the return link. |

### 9.3 Deliberate deviations to be aware of
- **Worked example mismatch:** the design doc's "Buy £500 → £64.00 (+28%)" row
  is wrong for its own formula; the code follows the formula and yields
  **£63.28 (+26.6%)**. The £100-buy and 10-share-sell rows match. Treat the
  formula (and the `amm.test.ts` expectations) as authoritative, not the doc's
  rounded table.
- **Reports/content are stored, admin-editable documents**, not regenerated
  from static text — the mechanics explainer in a report is rendered from the
  live config so each report is self-contained.

---

## 10. Guidance for future changes

- **A stock's id is not its owner's uid.** It usually is, but a claimed stock keeps the id it was listed with (§12). Server: `findStock(tx, R, {stockId | uid})`; shared: `stockOfPlayer`/`resolveStock`; web: `useGame().stockOf(idOrUid)` / `myStock` (and `photoOf`/`tickerOf`, `stockHref`/`profileHref` accept either). Anything paid to or decided for "the stock's player" must go through `ownerId` and cope with null.

- **Everything game-related is per server.** New collections go under `servers/{id}` (add them to `serverPaths`, `SERVER_COLLECTIONS`, the rules, and the migration's `COPIED` list if legacy data exists). New callables take `serverId` through `gameCtx` and use `refs(serverId)`; never reach `db.collection("…")` for game data. Player-visible text must not say "server" or "group". New links go through `ServerLink`.
- **Never let the client write game state.** New mutations must be Cloud
  Functions; keep `firestore.rules` write rules at `if false`.
- **Put maths in `shared/`.** If the client needs a preview (it almost always
  does), the formula belongs in `shared/` so server and client agree.
- **Everything that spends or earns money runs inside a transaction** and reads
  config/state first. Follow the patterns in `trading.ts` and `weeklyClose.ts`.
- **New config belongs in three places:** `GameConfig` (`types.ts`),
  `DEFAULT_CONFIG` + `CONFIG_BOUNDS` (`config.ts`). The admin editor and
  validation pick it up automatically.
- **Add a unit test in `shared/test/` for any new formula** and an integration
  test in `functions/test/` for any new function; CI blocks deploys on failure.
- **Denormalised names** (`traderName`, `stockName`, `authorName`,
  `taggedName`) must be kept in sync — see `rename.ts` for the pattern.
- Rule `exists()` lookups count as reads (cached within a request): keep rules to a membership check per server.
- Keep the friend-group scale in mind: `readWorld` loads every player/stock/
  holding, which is fine for tens of documents but is not built for thousands.

---

## 11. Servers (multiple independent games)

### 11.1 Model
- A **server** is one friend group's game. `servers/{code}`; the code is 6 random digits, first non-zero, generated by `createServer` with a create-only write and retried on collision. It is immutable; only the display `name` can change. Nothing crosses between servers: no shared cash, stocks, prices, trades, posts, leaderboards or reports.
- **Only the admin creates servers** and the single global `admins/{uid}` list administers all of them (there are no per-server admins). Archiving makes a server read-only; there is no delete.
- **One login per person.** Registration (`registrations/{uid}`) is global and unchanged. Approval chooses the server; `addPlayerToServer` adds an existing user to another. A user has a separate player/cash/stock/ticker/display name in each server. Membership = the existence of `servers/{id}/players/{uid}`; `users/{uid}.serverIds` is a cache for the client.
- **Names and tickers** are unique only within a server.

### 11.2 Concealment
Players must never learn multiple servers exist. Only users with two or more memberships (and the admin, in Admin) see anything server-related: the server name in the top bar, the account-menu switcher, the picker, and `?s=` in URLs. For everyone else `serverParam` is null, the server resolves silently from their only membership, a stray `?s=` for a server they aren't in is ignored, and no error, notification, feed post, Discord message, report or page says "server" or "group". Enforced by `web/test/concealment.test.tsx`, the href scan, and integration tests asserting error wording.

### 11.3 Routing
`resolveServer({requested, lastUsed, memberships, isAdmin})`: a valid `?s=` for one of your servers (any server, for an admin) wins; else your only membership; else the last-used server on this device (localStorage, per uid); else the picker (2+), or the registration/pending screen (none). The admin with no server yet gets the Admin page. All hrefs go through `ServerLink`/`serverHref`.

### 11.4 Maintenance mode
`system/maintenance {enabled}` is a global kill switch. While on: `gameCall` rejects every signed-in call (`unavailable`, "The game is being upgraded, back shortly."), and `closeScheduler`, `discordDigest`, `checkPriceAlerts`, `onStockTraded` and `discordDeliver` skip their work (one extra read each). Only `setMaintenance` stays available. The Shell shows a banner. A due weekly close simply waits until it is switched off. (The prompt also allowed a per-server flag; `ServerDoc.maintenance` is honoured by `requireServer` but nothing sets it yet.)

### 11.5 Migration (`scripts/migrate-to-servers.mjs`)
A local Node script (Admin SDK; not a deployed function): `--project`, `--name`, `--backup-dir`, `--execute`. Without `--execute` it is a dry run that reads and prints but writes nothing (no Firestore, no files) and prints the server code it would use (the code is derived deterministically from project + name, with the same format and collision check as `createServer`, so the real run uses the same one). In order: check prerequisites (maintenance on, next `closesAt` more than 2 hours away; the real run refuses otherwise) → back up every top-level collection (recursively) to JSON with per-collection counts, aborting on any read failure → plan → **copy** the 17 collections (`COPIED`) to `servers/{code}/…` with ids and fields unchanged, plus `users/{uid}.serverIds` for every player → verify per-collection counts, **every document**, and checksum totals (Σ cash, Σ poolCash/poolShares/price, prize pool, week) and print PASS/FAIL (non-zero exit on FAIL). Idempotent and resumable: it only `create()`s documents that don't exist, leaves matching ones alone, and treats a *differing* existing document as a conflict that stops the run rather than overwriting newer data; a re-run finds its earlier server via `migration.source == "legacy"`. The legacy top-level collections are never modified or read by the new code (rules deny them); `scripts/delete-legacy.mjs` removes them later behind a typed confirmation phrase, only if the migration is marked complete and the new copy is at least as large. Deviation from the brief: the prerequisite checks run *before* the backup (reads only), so a refused run leaves no backup folder behind. The cutover checklist and rollback are in the README.

### 11.6 Costs
Still two Cloud Scheduler jobs. The per-minute tick is one `servers` query plus one collection-group query regardless of how many servers exist; clients listen to one server only, so reads scale with the active server's size. Rule `exists()` lookups count as reads (cached within a request).

---

## 12. Unclaimed stocks

A stock can exist for someone with no account. `Stock.ownerId` is null while unclaimed.

- **Listing.** Admin → Unclaimed stocks (`listUnclaimedStock`): name, optional ticker and photo. The admin may set the ticker (`setTicker {stockId}`), photo (`setStockPhoto {stockId}`; on owned stocks admins can still only remove) and name (`renamePlayer {stockId}`) of an unclaimed stock, from its stock page (`UnclaimedStockAdmin`), and delist it (`delistPlayer {stockId}`).
- **Behaviour.** It trades, shorts, alerts and takes tagged posts like any stock, gets pool top-ups, and counts in the median listing price and the index. It has no owner, so: no CEO bonus accrues (`weeklyClose` pays bonuses by `ownerId`), it can't win Biggest Mover (awards go to players), it is never idle, it has no Player tab, and Discord messages about it are reworded to name the stock instead of pinging an owner (`bigTradeMessage`, `recordMessage`, `listingMessage` with a null owner).
- **Claiming.** At approval (Pending sign-ups, or Add an existing user) the admin picks **Tie to …** (`claimStockId`). The player is created exactly as any newcomer (catch-up `startingCash`, no bonus back-pay) and plays under the stock's name; the stock keeps its id and state, its ticker cooldown is cleared, and a feed post + `claimMessage` announce it. The UI preselects a stock when the sign-up used its invite link or registered under its name (`suggestedClaim`), and confirms before tying.
- **Invite links.** `…/?claim=<serverId>-<stockId>` (copied from the admin UI). `ClientEffects` stashes the code in sessionStorage (`lib/claim.ts`), `register` validates it (unclaimed + listed, else silently dropped) and stores `registration.claim`. A hint only: approval decides.
- **Leaving.** Nothing is automatic. Admin → Players → **Make unclaimed** (`unclaimStock`) keeps the stock trading without its player, who is deactivated; **Delist** is still the "remove the stock and pay holders out" option. A stock made unclaimed can be claimed by a later sign-up (for a claim, only *active* players block the name, since the departed player still carries it). The departed player cannot be re-attached (their player doc still exists).
- **Web.** `/stock?id=` accepts a stock id or a player uid; a player with no stock gets their profile alone. Unclaimed stocks show "· unclaimed" on the market and stock page.

---

## 13. PR previews (demo mode)

Every PR gets a demo build at `stonker.net/pr-preview/pr-<n>/`: the real web app
and the **real Cloud Functions code** running in the browser against an
in-memory Firestore (`web/src/demo/`), with a seeded fake game and a persona
switcher. Enabled by `NEXT_PUBLIC_DEMO=true`, which swaps the Firebase modules
for fakes at build time; a normal build contains none of it. Pages serves the
`gh-pages` branch: production at the root, previews under `pr-preview/`. Full
details, and when a feature needs seed data: `docs/PR_PREVIEWS.md`.

---

## 14. Deploys

Merging to `main` runs **Deploy** (`.github/workflows/deploy-pages.yml`): tests →
backend (only if `functions/`, `shared/`, rules, indexes or `firebase.json`
changed since the `backend-deployed` tag; gated by the `production` environment's
required reviewer; uses the `FIREBASE_DEPLOY_KEY` environment secret) → website
to `gh-pages`. The website waits for the backend. Setup and recovery:
`docs/DEPLOYING.md`.

---

## 15. Big Screen Mode (party mode)

A session an admin runs at a party: a TV shows live prices, and phones get
two-button Quick Trade. Spec and reasons: `docs/BIG_SCREEN_MODE.md`.
**The backend, admin controls and phone page are in place; the TV page follows.**

- **State:** one doc per game, `meta/bigScreen`. Every trade callable reads it in
  its transaction (`readParty`, one extra read) and passes it down as
  `TradeCtx.party`. `liveSession` treats a session past `endsAt` as off even
  before the scheduler has tidied it up.
- **What it changes:** trading fee 0 (`tradingFee`), trades tagged with
  `bigScreenSessionId`, routine trade and record posts to Discord skipped
  (`announceTrade`, `tradeTick`), and `quickTrade` allowed. **Nothing else.** Pools
  keep their normal depth: changing depth at a constant price creates free
  money (buy shallow, sell deep), so don't add it.
- **Shared trade code:** `trade`, `openShort` and `quickTrade` all finish in
  `settleSpot` (trading.ts) or `settleOpenShort`/`settleCover` (shorts.ts). A
  zero-fee trade doesn't write `meta/state`, so party trades don't queue on it.
- **One short per stock:** a quick 😡 adds to the short you already have there.
  A partial buy-back shrinks it and files the covered part as its own closed
  short, so realised P/L still adds up.
- **Ending** (`endParty`): by the admin, at `endsAt` (scheduler), at the weekly
  close, or on archiving. One transaction writes the recap to the session, the
  feed and Discord. A reset just deletes the session.
- **IPO requests:** the TV's QR code carries `?party=<serverId>-<sessionId>`.
  `register` announces the sign-up only in that party, so nobody sees sign-ups
  meant for another game.
- **Web:** `GameProvider` listens to the session doc and exposes `party` (on right
  now, or null), `lastParty` (the doc, even once over, for its recap) and
  `feePct` (0 during a party). Trade previews use `feePct`, never
  `config.tradingFeePct`. `Shell` shows the banner, `app/quick` is the phone
  page, and `components/admin/BigScreenAdmin.tsx` starts, changes and ends one.
- **Quick Trade buttons** run the server's own `planQuickTrade` to say what a tap
  will do (`lib/quick.ts`). Cards keep a fixed order and height, so nothing
  moves under a thumb. The £ amount is remembered per device and game.
- **The feed** gives each party one item (`PartyFeedItem`) instead of one per quick
  trade. `lib/partyFeed.ts` cuts the trade list at the parties in the session doc and
  its `past`, so `useFeedTrades` never reads a party's quick trades until someone
  opens the item; it only asks for that party's normal trades (`quick == false`,
  equality filters, so no composite index). The recap post (`Post.party.event ==
  "recap"`) is folded into the item. Trades with a post attached show as the post.
- **The TV** (`app/bigscreen`, admin only) gets the whole window from `Shell`. It is
  the only page that listens to every trade. The graph is a canvas
  (`components/tv/TvChart`), its maths is in `lib/tv.ts`, and a stock keeps its
  colour while it's shown. IPO requests and moves of 5% in a minute pop up over the
  graph. When the party ends it shows the recap.
- **QR code:** `partyUrl` (`lib/claim.ts`) links to `/quick/?party=<code>`. The code is
  kept for the tab like an invite code and sent with `register`; people who already
  play just land on Quick Trade.
