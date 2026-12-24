import { HttpsError } from "firebase-functions/v2/https";
import { FieldValue } from "firebase-admin/firestore";
import {
  advanceClosesAt,
  assignTickers,
  computeAwards,
  effectiveClosesAt,
  formatCloseTime,
  marginStatus,
  nextMarginFlags,
  summariseLiquidations,
  positionFromTrades,
  weeklyCloseMessage,
  type Holding,
  ceoBonus,
  isIdleSince,
  leaderboardScore,
  quoteCloseShort,
  shortBorrowFee,
  shortsLiability,
  mean,
  mechanicsExplainer,
  median,
  netWorth,
  NET_WORTH_HISTORY_MAX,
  reportToMarkdown,
  targetPoolCash,
  topUpPool,
  weeklyGrowth,
  weeklyPrizeWinners,
  type GrowthRow,
  type LeaderboardRow,
  type Player,
  type PlayerSnapshot,
  type Post,
  type PrizeWinner,
  type ReportFlag,
  type Short,
  type Stock,
  type StockWeekStats,
  type Trade,
  type TradeMove,
  type WeeklyReport,
} from "@fsm/shared";
import { auditEntry, auditRef, db, holdingsByUid, readConfig, readState, readWorld, type Refs } from "./common";
import { endParty } from "./bigScreen";
import { enqueueDiscord } from "./discord";
import { announceMargin, marginPatch } from "./margin";

export interface CloseOptions {
  /** "admin" = the Admin page button; "schedule" = `closeScheduler` once `closesAt` has passed. */
  trigger: "admin" | "schedule";
  actorId: string | null;
  /**
   * The week the caller saw, so a double-click or two overlapping scheduler
   * runs can't close two weeks. Admin: a mismatch is an error. Scheduler: a
   * mismatch (someone else just closed it) is a quiet skip.
   */
  expectedWeek?: number;
}

export type CloseResult =
  | { closed: true; week: number; reportId: string; winners: PrizeWinner[]; prize: number }
  | { closed: false; reason: string };

/**
 * §6 weekly close, in order:
 *   snapshot → allowance → CEO bonus → pool top-up → leaderboard + winners →
 *   split prize → store report.
 * Runs as a single Firestore transaction so balances are never half-updated
 * and trades can't interleave with the close.
 *
 * A Big Screen session is ended first (its recap belongs to the week it was in).
 * The transaction checks again, so a week never closes with a party on.
 */
export async function closeWeek(R: Refs, opts: CloseOptions): Promise<CloseResult> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await closeWeekOnce(R, opts);
    if (res !== "partyOn") return res;
    await endParty(R, "weeklyClose", opts.actorId);
  }
  throw new HttpsError("aborted", "A party kept starting while the week was closing. Try again.");
}

async function closeWeekOnce(R: Refs, opts: CloseOptions): Promise<CloseResult | "partyOn"> {
  const now = Date.now();

  return db.runTransaction(async (tx): Promise<CloseResult | "partyOn"> => {
    // ---------- Reads ----------
    const cfg = await readConfig(tx, R);
    const { state } = await readState(tx, R, now);
    const week = state.currentWeek;
    const closesAt = effectiveClosesAt(state, now);

    if (opts.expectedWeek !== undefined && opts.expectedWeek !== week) {
      if (opts.trigger === "schedule") return { closed: false, reason: `Week ${opts.expectedWeek} was already closed.` };
      throw new HttpsError("failed-precondition", `Week ${opts.expectedWeek} is already closed (current week is ${week}).`);
    }
    // Re-checked inside the transaction: an admin may have moved the close later since the scheduler looked.
    if (opts.trigger === "schedule" && now < closesAt) {
      return { closed: false, reason: `Not due until ${new Date(closesAt).toISOString()}.` };
    }
    if ((await tx.get(R.bigScreen())).data()?.active) return "partyOn";
    // A close at or after the due time moves the next one on by whole weeks;
    // an early manual close leaves it where it is (the admin can edit it).
    const nextClosesAt = now >= closesAt ? advanceClosesAt(closesAt, now) : closesAt;

    const world = await readWorld(tx, R);
    const [tradesSnap, postsSnap, prevSnap, openShortsSnap] = await Promise.all([
      tx.get(R.col("trades").where("week", "==", week)),
      tx.get(R.col("posts").where("week", "==", week)),
      tx.get(R.report(week - 1)),
      tx.get(R.col("shorts").where("status", "==", "open")),
    ]);
    const openShorts = openShortsSnap.docs.map((d) => d.data() as Short);
    // Existing net-worth history, so this week's point can be appended.
    const activePlayerIds = world.players.filter((p) => p.isActive).map((p) => p.uid);
    const historySnaps = await Promise.all(activePlayerIds.map((uid) => tx.get(R.netWorthHistory(uid))));
    const historyOf = new Map(activePlayerIds.map((uid, i) => [uid, historySnaps[i].data()?.points ?? []]));
    // Holdings from before cost tracking: rebuild cost basis / holding run from each owner's trades (once).
    const needsStats = (h: Holding) => h.costBasis == null || h.holdingSince == null;
    const legacyUids = [...new Set(world.holdings.filter(needsStats).map((h) => h.uid))];
    const legacyTradeSnaps = await Promise.all(legacyUids.map((uid) => tx.get(R.col("trades").where("traderId", "==", uid))));
    const backfill = new Map<string, { costBasis: number; holdingSince: number }>();
    legacyUids.forEach((uid, i) => {
      const mine = legacyTradeSnaps[i].docs.map((d) => d.data() as Trade);
      for (const h of world.holdings) {
        if (h.uid !== uid || !needsStats(h)) continue;
        const pos = positionFromTrades(mine.filter((t) => t.stockId === h.stockId), 0);
        backfill.set(`${h.uid}_${h.stockId}`, { costBasis: pos.costBasis, holdingSince: pos.holdingSince ?? 0 });
      }
    });
    const holdingStats = (h: Holding) => backfill.get(`${h.uid}_${h.stockId}`) ?? { costBasis: h.costBasis ?? 0, holdingSince: h.holdingSince ?? 0 };
    const trades = tradesSnap.docs.map((d) => d.data() as Trade);
    const posts = postsSnap.docs.map((d) => d.data() as Post).filter((p) => !p.system);
    const prevReport = prevSnap.exists ? (prevSnap.data() as WeeklyReport) : null;

    // Mutable working copies.
    const players = new Map<string, Player>(world.players.filter((p) => p.isActive).map((p) => [p.uid, { ...p }]));
    const stocks = new Map<string, Stock>(world.stocks.filter((s) => s.listed).map((s) => [s.id, { ...s }]));
    const byUid = holdingsByUid(world.holdings);
    const priceOf = (id: string) => stocks.get(id)?.price;
    // Open shorts by owner, so net worth can subtract their liability (Option B:
    // an open short never raises net worth, so it can't game the leaderboard).
    const shortsByOwner = new Map<string, Short[]>();
    for (const s of openShorts) {
      const list = shortsByOwner.get(s.ownerId) ?? [];
      list.push(s);
      shortsByOwner.set(s.ownerId, list);
    }
    const shortLiabilityOf = (uid: string) => {
      const list = shortsByOwner.get(uid);
      if (!list || list.length === 0) return 0;
      return shortsLiability(list, (i) => {
        const stock = stocks.get(list[i].stockId);
        if (!stock || !(stock.poolShares > list[i].shares)) return undefined;
        try {
          return quoteCloseShort(stock, list[i].shares, cfg.tradingFeePct).cost;
        } catch {
          return undefined;
        }
      });
    };
    const worthOf = (p: Player) => netWorth(p.cash, byUid.get(p.uid) ?? [], priceOf) - shortLiabilityOf(p.uid);
    const holdingsValueOf = (p: Player) => netWorth(p.cash, byUid.get(p.uid) ?? [], priceOf) - p.cash;

    // ---------- Idle flagging (§5) ----------
    const newlyIdle: string[] = [];
    for (const p of players.values()) {
      const idle = isIdleSince(p.lastActiveAt, now, cfg.idleThresholdWeeks);
      if (idle && !p.isIdle) newlyIdle.push(p.displayName);
      p.isIdle = idle;
    }
    const earning = () => [...players.values()].filter((p) => !p.isIdle);

    // ---------- 1. Snapshot all balances ----------
    const snapshot: PlayerSnapshot[] = [...players.values()].map((p) => ({
      uid: p.uid,
      name: p.displayName,
      cash: p.cash,
      holdingsValue: holdingsValueOf(p),
      netWorth: worthOf(p),
      isIdle: p.isIdle,
    }));

    // ---------- 2. Weekly allowance to active players ----------
    const allowanceOf = new Map<string, number>();
    for (const p of earning()) {
      p.cash += cfg.weeklyAllowance;
      p.totalAllowances += cfg.weeklyAllowance;
      allowanceOf.set(p.uid, cfg.weeklyAllowance);
    }
    const allowancesPaid = cfg.weeklyAllowance * allowanceOf.size;

    // ---------- 3. CEO bonus ----------
    // Paid to a stock's owner. An unclaimed stock has none, so nothing accrues
    // for it: whoever claims it later starts from scratch.
    const stockOfOwner = new Map<string, Stock>();
    for (const s of stocks.values()) if (s.ownerId) stockOfOwner.set(s.ownerId, s);
    const heldByOthers = new Map<string, number>();
    for (const h of world.holdings) {
      if (stocks.get(h.stockId)?.ownerId === h.uid) continue;
      heldByOthers.set(h.stockId, (heldByOthers.get(h.stockId) ?? 0) + h.shares);
    }
    const bonusOf = new Map<string, number>();
    for (const p of earning()) {
      const stock = stockOfOwner.get(p.uid);
      if (!stock) continue;
      const bonus = ceoBonus(heldByOthers.get(stock.id) ?? 0, stock.price, cfg.bonusRate);
      if (bonus > 0) {
        p.cash += bonus;
        p.totalBonus += bonus;
        bonusOf.set(p.uid, bonus);
      }
    }
    const bonusesPaid = [...bonusOf.values()].reduce((a, b) => a + b, 0);

    // ---------- 3b. Short borrow fees ----------
    // Each open short pays a weekly fee on its current value into the prize pool.
    // Charged to the owner's cash (even if idle/deactivated: the position is live).
    let borrowFeesCollected = 0;
    const borrowFeeWrites: { shortId: string; total: number }[] = [];
    for (const short of openShorts) {
      const stock = stocks.get(short.stockId);
      if (!stock) continue;
      const fee = shortBorrowFee(short.shares, stock.price, cfg.shortBorrowFeePct);
      if (fee <= 0) continue;
      const owner = players.get(short.ownerId);
      if (owner) owner.cash -= fee;
      else tx.update(R.player(short.ownerId), { cash: FieldValue.increment(-fee) });
      borrowFeesCollected += fee;
      borrowFeeWrites.push({ shortId: short.id, total: short.borrowFeesPaid + fee });
    }

    // ---------- 4. Top up pool depth (§2.1) ----------
    const avgNetWorth = mean(earning().map(worthOf)) ?? cfg.baseStartingCash;
    const target = targetPoolCash(avgNetWorth, cfg.targetTradeSize, cfg.targetImpact);
    const toppedUp = new Map<string, number>();
    for (const s of stocks.values()) {
      const t = topUpPool(s, target);
      if (t.addCash > 0) {
        s.poolCash = t.newPoolCash;
        s.poolShares = t.newPoolShares;
        s.k = s.poolCash * s.poolShares;
        // Price is unchanged by construction; recompute to avoid drift.
        s.price = s.poolCash / s.poolShares;
        toppedUp.set(s.id, t.addCash);
      }
    }
    const poolTopUps = [...toppedUp.values()].reduce((a, b) => a + b, 0);

    // ---------- 5. Leaderboard + weekly prize winners ----------
    const growth: GrowthRow[] = [...players.values()].map((p) => {
      const end = worthOf(p);
      const allowance = allowanceOf.get(p.uid) ?? 0;
      return {
        uid: p.uid,
        name: p.displayName,
        netWorthStart: p.netWorthWeekStart,
        netWorthEnd: end,
        allowance,
        bonus: bonusOf.get(p.uid) ?? 0,
        weeklyGrowth: weeklyGrowth(p.netWorthWeekStart, end, allowance),
      };
    });
    growth.sort((a, b) => b.weeklyGrowth - a.weeklyGrowth);
    const winners = weeklyPrizeWinners(
      growth.map((g) => ({
        playerId: g.uid,
        name: g.name,
        growth: g.weeklyGrowth,
        netWorthStart: g.netWorthStart,
        isIdle: players.get(g.uid)!.isIdle,
      })),
      state.prizePool,
      cfg.prizeSplitPct,
    );

    // ---------- 6. Split the prize pool among the winners, reset to 0 ----------
    // Rolls over untouched when nobody is eligible.
    const prizePoolBeforePayout = state.prizePool;
    for (const w of winners) players.get(w.playerId)!.cash += w.prizeAmount;
    const prizePaid = winners.length > 0 ? state.prizePool : 0;

    // ---------- 6b. Margin, after allowances, CEO bonuses, borrow fees and prizes ----------
    const marginPoolOf = (id: string) => stocks.get(id);
    const marginUpdates = new Map<string, { patch: Record<string, unknown>; announce: () => void }>();
    for (const p of players.values()) {
      const mine = shortsByOwner.get(p.uid) ?? [];
      if (mine.length === 0 && !p.marginCall && p.marginWarnedAt === undefined) continue;
      const status = marginStatus(p.cash, mine, marginPoolOf, cfg);
      const next = nextMarginFlags(p, status, now);
      if (!next.changed) continue;
      marginUpdates.set(p.uid, {
        patch: marginPatch(next.flags),
        // Week N's posts are dated into week N+1 like the close post itself.
        announce: () => announceMargin(tx, R, p, next.event, next.flags, status, week + 1, now),
      });
    }

    const leaderboard: LeaderboardRow[] = [...players.values()]
      .map((p) => ({
        uid: p.uid,
        name: p.displayName,
        score: leaderboardScore(worthOf(p), p.startingCash, p.totalAllowances),
        netWorth: worthOf(p),
        isIdle: p.isIdle,
      }))
      // Idle players are shown but not ranked: they sort after everyone active.
      .sort((a, b) => Number(a.isIdle) - Number(b.isIdle) || b.score - a.score);

    // ---------- 7. Report ----------
    const stockStats: StockWeekStats[] = [...stocks.values()]
      .map((s) => ({
        stockId: s.id,
        name: s.displayName,
        open: s.weekOpenPrice,
        close: s.price,
        high: s.weekHigh,
        low: s.weekLow,
        pctChange: s.weekOpenPrice > 0 ? s.price / s.weekOpenPrice - 1 : 0,
        tradeCount: s.weekTradeCount,
        poolCash: s.poolCash,
        toppedUpCash: toppedUp.get(s.id) ?? 0,
      }))
      .sort((a, b) => b.pctChange - a.pctChange);

    const moves: TradeMove[] = trades.map((t) => ({
      tradeId: t.id,
      traderName: t.traderName,
      stockName: t.stockName,
      side: t.side,
      cashAmount: t.cashAmount,
      movePct: t.priceAfter / t.priceBefore - 1,
    }));
    const largestMoves = [...moves].sort((a, b) => Math.abs(b.movePct) - Math.abs(a.movePct)).slice(0, 5);

    const allPlayers = [...players.values()];
    const totalCash = allPlayers.reduce((a, p) => a + p.cash, 0);
    const totalStockValue = allPlayers.reduce((a, p) => a + holdingsValueOf(p), 0);
    const totalNetWorth = totalCash + totalStockValue;
    const activeWorths = earning().map(worthOf);
    const wealthTop = activeWorths.length ? Math.max(...activeWorths) : 0;
    const wealthBottom = activeWorths.length ? Math.min(...activeWorths) : 0;
    const prices = stockStats.map((s) => s.close);
    const index = (mean([...stocks.values()].map((s) => s.price / s.listPrice)) ?? 1) * 100;
    const linkedTrades = trades.filter((t) => t.linkedPostId).length;

    const liquidations = summariseLiquidations(trades, (uid) => world.players.find((p) => p.uid === uid)?.bankruptAt);
    const flags = computeFlags(cfg, stockStats, [...stocks.values()], world.holdings, trades, allPlayers);

    // Weekly awards (also profile badges).
    const tickers = assignTickers(world.stocks);
    const awards = computeAwards({
      weekStartedAt: state.weekStartedAt,
      now,
      nameOf: (uid) => players.get(uid)?.displayName,
      tickerOf: (id) => tickers.get(id) ?? "",
      stocks: [...stocks.values()].map((s) => ({ id: s.id, ownerId: s.ownerId, name: s.displayName, weekOpenPrice: s.weekOpenPrice, price: s.price })),
      holdings: world.holdings
        .filter((h) => h.shares > 0 && stocks.has(h.stockId))
        .map((h) => ({ uid: h.uid, stockId: h.stockId, shares: h.shares, price: stocks.get(h.stockId)!.price, ...holdingStats(h) })),
      posts: posts.map((p) => ({ id: p.id, authorId: p.authorId, text: p.text, reactionCount: p.reactionCount, down: p.reactions?.down?.length ?? 0, createdAt: p.createdAt })),
    });

    const summary: Record<string, number> = {
      totalCash,
      totalStockValue,
      totalNetWorth,
      allowancesPaid,
      bonusesPaid,
      feesCollected: state.weekFees,
      prizePool: prizePoolBeforePayout,
      medianPrice: median(prices) ?? 0,
      index,
      avgMovePerTrade: mean(moves.map((m) => Math.abs(m.movePct))) ?? 0,
      avgNetWorth,
      wealthGap: wealthTop - wealthBottom,
      activePlayers: activeWorths.length,
      tradeCount: trades.length,
      postCount: posts.length,
    };
    const changes: Record<string, number | null> = {};
    for (const [k, v] of Object.entries(summary)) {
      const prev = prevReport?.summary?.[k];
      changes[k] = typeof prev === "number" ? v - prev : null;
    }

    const reportRef = R.report(week);
    const reportBody: Omit<WeeklyReport, "markdown"> = {
      id: reportRef.id,
      week,
      periodStart: state.weekStartedAt,
      periodEnd: now,
      generatedAt: now,
      trigger: opts.trigger,
      settings: cfg,
      explainer: mechanicsExplainer(cfg),
      money: {
        totalCash,
        totalStockValue,
        totalNetWorth,
        allowancesPaid,
        bonusesPaid,
        poolTopUps,
        feesCollected: state.weekFees,
        prizePoolBeforePayout,
        prizePaid,
        cashPct: totalNetWorth > 0 ? totalCash / totalNetWorth : 0,
        stockPct: totalNetWorth > 0 ? totalStockValue / totalNetWorth : 0,
      },
      prices: { medianPrice: summary.medianPrice, index, stocks: stockStats },
      health: {
        avgMovePerTrade: summary.avgMovePerTrade,
        largestMoves,
        avgNetWorth,
        targetPoolCash: target,
        wealthTop,
        wealthBottom,
        wealthGap: wealthTop - wealthBottom,
      },
      activity: {
        totalPlayers: allPlayers.length,
        activePlayers: activeWorths.length,
        idlePlayers: allPlayers.length - activeWorths.length,
        newlyIdle,
        tradeCount: trades.length,
        postCount: posts.length,
        linkedTradePct: trades.length ? linkedTrades / trades.length : 0,
      },
      highlights: {
        leaderboard,
        growth,
        winners,
        biggestGainers: stockStats.filter((s) => s.pctChange > 0).slice(0, 3).map((s) => ({ name: s.name, pctChange: s.pctChange })),
        biggestLosers: [...stockStats].reverse().filter((s) => s.pctChange < 0).slice(0, 3).map((s) => ({ name: s.name, pctChange: s.pctChange })),
        topPosts: [...posts]
          .filter((p) => p.reactionCount > 0)
          .sort((a, b) => b.reactionCount - a.reactionCount)
          .slice(0, 3)
          .map((p) => ({ postId: p.id, authorName: p.authorName, text: p.text, reactionCount: p.reactionCount })),
        awards,
        ...(liquidations.length ? { liquidations } : {}),
      },
      flags,
      snapshot,
      summary,
      changes,
    };
    const report: WeeklyReport = { ...reportBody, markdown: reportToMarkdown(reportBody) };

    // ---------- Writes ----------
    for (const p of players.values()) {
      const endWorth = worthOf(p);
      tx.update(R.player(p.uid), {
        cash: p.cash,
        isIdle: p.isIdle,
        totalAllowances: p.totalAllowances,
        totalBonus: p.totalBonus,
        // Next week's baseline includes this week's payouts and prize.
        netWorthWeekStart: endWorth,
        ...(marginUpdates.get(p.uid)?.patch ?? {}),
      });
      marginUpdates.get(p.uid)?.announce();
      // Append this week's net-worth sample, keeping the most recent N.
      const points = [...(historyOf.get(p.uid) ?? []), { week, t: now, v: endWorth }].slice(-NET_WORTH_HISTORY_MAX);
      tx.set(R.netWorthHistory(p.uid), { uid: p.uid, points });
      // And the closing value as the last fine-grained point of the week (no read: a blind append).
      tx.set(R.series(p.uid, week), { uid: p.uid, week, points: FieldValue.arrayUnion({ t: now, v: endWorth }), openSince: now, updatedAt: now }, { merge: true });
    }
    // Bankrupt players come back at the start of each new week (§bankruptcy).
    // They were deactivated, so they're not in `players`; reactivate directly.
    for (const p of world.players) {
      if (p.bankruptAt && !p.isActive) {
        tx.update(R.player(p.uid), { isActive: true, bankruptAt: FieldValue.delete(), lastActiveAt: now, netWorthWeekStart: worthOf(p) });
      }
    }
    for (const s of stocks.values()) {
      tx.update(R.stock(s.id), {
        poolCash: s.poolCash,
        poolShares: s.poolShares,
        k: s.k,
        price: s.price,
        weekOpenPrice: s.price,
        weekHigh: s.price,
        weekLow: s.price,
        weekTradeCount: 0,
        // Legacy: the feed sparkline's price list is no longer kept.
        recentPrices: FieldValue.delete(),
      });
    }
    for (const [key, stats] of backfill) {
      const h = world.holdings.find((x) => `${x.uid}_${x.stockId}` === key)!;
      tx.update(R.holding(h.uid, h.stockId), stats);
    }
    // Borrow fees collected this close seed next week's prize pool.
    tx.set(R.state(), {
      currentWeek: week + 1,
      prizePool: state.prizePool - prizePaid + borrowFeesCollected,
      weekFees: 0,
      weekStartedAt: now,
      lastCloseAt: now,
      closesAt: nextClosesAt,
      avgNetWorth,
    });
    // Denormalised close time the scheduler queries, in the same transaction.
    tx.update(R.server(), { closesAt: nextClosesAt });
    for (const w of borrowFeeWrites) tx.update(R.short(w.shortId), { borrowFeesPaid: w.total });
    tx.set(reportRef, report);

    const postRef = R.col("posts").doc();
    const growthText = (g: number) => `${(g * 100).toFixed(2)}%`;
    const winnerText =
      winners.length === 0
        ? "No eligible winner; the prize pool rolls over."
        : winners.length === 1
          ? `${winners[0].name} wins the £${prizePaid.toFixed(2)} prize pool with ${growthText(winners[0].growth)} weekly growth.`
          : `The £${prizePaid.toFixed(2)} prize pool is split: ${winners
              .map((w, i) => `${i + 1}. ${w.name} £${w.prizeAmount.toFixed(2)} (${growthText(w.growth)})`)
              .join(", ")}.`;
    const sysPost: Post = {
      id: postRef.id,
      authorId: "system",
      authorName: "Market",
      taggedStockId: null,
      taggedName: null,
      text: `Week ${week} closed. ${winnerText} Week ${week + 1} closes ${formatCloseTime(nextClosesAt)}.`,
      linkedTradeId: null,
      linkedTradeSummary: null,
      reactions: {},
      reactionCount: 0,
      system: true,
      week: week + 1,
      createdAt: now,
    };
    tx.set(postRef, sysPost);
    enqueueDiscord(tx, R, "high", "weeklyClose", weeklyCloseMessage({
      week,
      prizePaid,
      winners,
      index,
      indexChange: changes.index ?? null,
      awards,
    }), now);
    tx.set(
      auditRef(),
      auditEntry(opts.actorId ?? "scheduler", "weeklyClose", reportRef.id, {
        week,
        trigger: opts.trigger,
        closesAt: { from: closesAt, to: nextClosesAt },
        prizePaid,
        winners: winners.map((w) => ({ playerId: w.playerId, prizeAmount: w.prizeAmount })),
      }, now, R.serverId),
    );

    return { closed: true, week, reportId: reportRef.id, winners, prize: prizePaid };
  });
}

function computeFlags(
  cfg: { flagMovePct: number; flagOwnershipPct: number; flagCollusionMinTrades: number },
  stats: StockWeekStats[],
  stocks: Stock[],
  holdings: { uid: string; stockId: string; shares: number }[],
  trades: Trade[],
  players: Player[],
): ReportFlag[] {
  const flags: ReportFlag[] = [];
  const nameOf = new Map(players.map((p) => [p.uid, p.displayName]));

  for (const s of stats) {
    if (Math.abs(s.pctChange) > cfg.flagMovePct) {
      flags.push({ type: "bigMove", message: `${s.name} moved ${(s.pctChange * 100).toFixed(1)}% this week.` });
    }
  }

  // Concentration: one player holds most of a stock's player-held shares.
  for (const s of stocks) {
    const hs = holdings.filter((h) => h.stockId === s.id && h.shares > 0);
    const total = hs.reduce((a, h) => a + h.shares, 0);
    // Ignore dust positions (under 1% of pool depth by value).
    if (total * s.price < 0.01 * s.poolCash) continue;
    const top = hs.reduce((best, h) => (h.shares > (best?.shares ?? 0) ? h : best), hs[0]);
    if (top && top.shares / total > cfg.flagOwnershipPct) {
      flags.push({
        type: "concentration",
        message: `${nameOf.get(top.uid) ?? top.uid} holds ${((top.shares / total) * 100).toFixed(0)}% of player-held ${s.displayName} shares.`,
      });
    }
  }

  // Possible collusion: two players repeatedly trading each other's stock.
  // Keyed trader > the traded stock's OWNER, so only stocks with a player behind them count.
  const ownerOf = new Map(stocks.map((s) => [s.id, s.ownerId]));
  const counts = new Map<string, number>();
  for (const t of trades) {
    const owner = ownerOf.get(t.stockId);
    if (!owner) continue;
    counts.set(`${t.traderId}>${owner}`, (counts.get(`${t.traderId}>${owner}`) ?? 0) + 1);
  }
  const seen = new Set<string>();
  for (const key of counts.keys()) {
    const [a, b] = key.split(">");
    const pair = [a, b].sort().join("|");
    if (seen.has(pair)) continue;
    seen.add(pair);
    const ab = counts.get(`${a}>${b}`) ?? 0;
    const ba = counts.get(`${b}>${a}`) ?? 0;
    if (ab >= cfg.flagCollusionMinTrades && ba >= cfg.flagCollusionMinTrades) {
      flags.push({
        type: "collusion",
        message: `${nameOf.get(a) ?? a} and ${nameOf.get(b) ?? b} traded each other's stock back and forth (${ab} / ${ba} trades).`,
      });
    }
  }
  return flags;
}
