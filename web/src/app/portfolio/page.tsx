"use client";

import Link from "@/components/ServerLink";
import { useMemo, useState } from "react";
import { collection, limit, orderBy, query, where } from "firebase/firestore";
import { formatCloseTime, positionFromTrades, quoteCloseShort, shortUnrealised, touchesHolding, type Trade } from "@fsm/shared";
import { useGame, usePaths } from "@/components/GameProvider";
import { PhotoEditor } from "@/components/PhotoEditor";
import { AlertList } from "@/components/AlertPanel";
import { LineChart } from "@/components/LineChart";
import { DonutChart } from "@/components/DonutChart";
import { StatCard } from "@/components/StatCard";
import { fb } from "@/lib/firebase";
import { useQuery } from "@/lib/hooks";
import { ago, changeClass, gbp, pct, shares, stockHref } from "@/lib/format";
import { useNetWorthPoints } from "@/lib/netWorth";
import { MarginCallBanner, RaiseCash, useMyMargin } from "@/components/MarginPrompt";

export default function PortfolioPage() {
  const { me, playerById, myHoldings, myShorts, myAlerts, stockById, holdings, config, feePct, myStock } = useGame();
  const uid = me?.uid ?? null;
  const paths = usePaths();
  // All of my trades, oldest-first cost basis needs the full history (not just recent).
  const myTrades = useQuery<Trade>(
    uid ? query(collection(fb().db, paths.trades), where("traderId", "==", uid), orderBy("createdAt", "desc"), limit(500)) : null,
    [uid],
  );
  // Weekly close history + the per-change series of recent weeks + the live value.
  const nwPoints = useNetWorthPoints(uid, uid ? playerById.get(uid)?.netWorth : undefined);
  const margin = useMyMargin();

  // Group my trades by stock for per-holding cost basis.
  const tradesByStock = useMemo(() => {
    const map = new Map<string, Trade[]>();
    for (const t of myTrades.data) {
      // Short opens/covers are trades too, but they don't change what you hold (forced sales do).
      if (!touchesHolding(t)) continue;
      const list = map.get(t.stockId) ?? [];
      list.push(t);
      map.set(t.stockId, list);
    }
    return map;
  }, [myTrades.data]);

  if (!me) return <p className="muted">Admins without a player account have no portfolio.</p>;
  const view = playerById.get(me.uid);
  const heldByOthers = holdings.filter((h) => h.stockId === myStock?.id).reduce((a, h) => a + h.shares, 0);
  const weekChange = view && me.netWorthWeekStart > 0 ? view.netWorth / me.netWorthWeekStart - 1 : 0;


  // Total unrealised P/L across all current holdings.
  const totalUnrealised = useMemo(
    () =>
      myHoldings.reduce((sum, h) => {
        const s = stockById.get(h.stockId);
        if (!s) return sum;
        return sum + positionFromTrades(tradesByStock.get(h.stockId) ?? [], s.price).unrealised;
      }, 0),
    [myHoldings, stockById, tradesByStock],
  );

  return (
    <div className="stack">
      <h1>Portfolio</h1>
      <MarginCallBanner />
      {me.isIdle && <div className="banner">You&apos;re marked idle — you&apos;ll reactivate automatically now you&apos;re back.</div>}
      <div className="stats">
        <StatCard label="Cash" value={me.cash} />
        <StatCard label="Holdings" value={view?.holdingsValue ?? 0} sub={<span className={changeClass(totalUnrealised)}>{totalUnrealised >= 0 ? "+" : ""}{gbp(totalUnrealised)} unrealised</span>} />
        <StatCard
          label="Net worth"
          value={view?.netWorth ?? 0}
          sub={<span className={changeClass(weekChange)}>{pct(weekChange)} this week</span>}
          spark={nwPoints.map((p) => p.v)}
        />
        <StatCard label="Score" value={view?.score ?? 0} format={(n) => n.toFixed(3)} sub="net worth ÷ (start + allowances)" />
      </div>

      <section className="card">
        <h2>Net worth over time</h2>
        {nwPoints.length < 2 ? (
          <p className="muted small">Your net worth is charted as soon as it moves: make a trade, or wait for someone to trade a stock you hold.</p>
        ) : (
          <LineChart points={nwPoints} label="Your net worth over time" ranges={["1D", "1W", "1M", "3M", "1Y"]} />
        )}
      </section>

      {(view?.netWorth ?? 0) > 0 && (
        <section className="card">
          <h2>Where your money is</h2>
          <DonutChart
            label="Your net worth by holding"
            centreLabel="Net worth"
            slices={[
              { id: "cash", label: "Cash", value: Math.max(0, me.cash), color: "#6e7681" },
              ...myHoldings.map((h) => {
                const s = stockById.get(h.stockId);
                return { id: h.stockId, label: s?.displayName ?? "Unknown", value: s ? h.shares * s.price : 0 };
              }),
            ]}
          />
          {myShorts.length > 0 && <p className="small muted">Open shorts aren&apos;t shown here: they&apos;re a buy-back you owe, not something you own.</p>}
        </section>
      )}

      <section className="card">
        <h2>Holdings</h2>
        {myHoldings.length === 0 ? (
          <p className="muted">You don&apos;t hold anything yet. <Link href="/market/">Browse the market</Link>.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Stock</th>
                  <th scope="col" className="num wide-only">Shares</th>
                  <th scope="col" className="num wide-only">Avg cost</th>
                  <th scope="col" className="num wide-only">Price</th>
                  <th scope="col" className="num">Value<span className="phone-only"> &amp; P/L</span></th>
                  <th scope="col" className="num wide-only">Unrealised P/L</th>
                  <th scope="col"><span className="sr-only">Chart</span></th>
                </tr>
              </thead>
              <tbody>
                {myHoldings.map((h) => (
                  <HoldingRow key={h.stockId} stockId={h.stockId} trades={tradesByStock.get(h.stockId) ?? []} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {(myShorts.length > 0 || me.marginCall) && (
        <section className={`card${me.marginCall ? " margin-card" : ""}`} id="margin">
          <h2>Margin</h2>
          <MarginSummary />
          {(me.marginCall || margin?.level === "call") && <RaiseCash shorts={myShorts} />}
        </section>
      )}

      {myShorts.length > 0 && (
        <section className="card">
          <h2>Open shorts</h2>
          <p className="small muted">A short&apos;s profit only counts toward the leaderboard once you close it.</p>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Stock</th>
                  <th scope="col" className="num wide-only">Shares</th>
                  <th scope="col" className="num wide-only">Opened at</th>
                  <th scope="col" className="num wide-only">Price now</th>
                  <th scope="col" className="num">P/L if closed</th>
                </tr>
              </thead>
              <tbody>
                {myShorts.map((s) => {
                  const stock = stockById.get(s.stockId);
                  let live = 0;
                  try {
                    if (stock) live = shortUnrealised(s, quoteCloseShort(stock, s.shares, feePct).cost);
                  } catch {
                    live = 0;
                  }
                  return (
                    <tr key={s.id}>
                      <th scope="row">
                        <Link href={stockHref(s.stockId)}>{s.stockName}</Link>
                        <span className="cell-sub">{shares(s.shares)} shares</span>
                        <span className="cell-sub">Opened {gbp(s.openPrice)} · now {gbp(stock?.price)}</span>
                      </th>
                      <td className="num wide-only">{shares(s.shares)}</td>
                      <td className="num wide-only">{gbp(s.openPrice)}</td>
                      <td className="num wide-only">{gbp(stock?.price)}</td>
                      <td className={`num ${changeClass(live)}`}>{live >= 0 ? "+" : ""}{gbp(live)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section className="card">
        <h2>Price alerts</h2>
        {myAlerts.length === 0 ? (
          <p className="muted small">No alerts. Set one from any stock page, e.g. &ldquo;tell me when James drops below £50&rdquo;.</p>
        ) : (
          <AlertList alerts={myAlerts} withStock />
        )}
      </section>

      {myStock && (
        <section className="card">
          <h2>Your stock</h2>
          {myStock.listed && <PhotoEditor />}
          <p>
            <Link href={stockHref(myStock.id)}>{myStock.displayName}</Link> trades at {gbp(myStock.price)}. Others hold{" "}
            {shares(heldByOthers)} shares ({gbp(heldByOthers * myStock.price)}), which earns you a CEO bonus of about{" "}
            {gbp(heldByOthers * myStock.price * config.bonusRate)} at weekly close.
          </p>
          <p className="small muted">
            Joined week {me.joinWeek} with {gbp(me.startingCash)} · allowances {gbp(me.totalAllowances)} · CEO bonuses {gbp(me.totalBonus)}
          </p>
        </section>
      )}

      <section className="card">
        <h2>Recent trades</h2>
        {myTrades.data.length === 0 ? (
          <p className="muted">No trades yet.</p>
        ) : (
          <ul className="plain trade-list">
            {myTrades.data.slice(0, 50).map((t) => (
              <li key={t.id} className="row between">
                <span>
                  {t.kind === "liquidation" ? "Force-sold" : t.forced ? "Force-covered" : t.side === "buy" ? "Bought" : "Sold"} {shares(t.shares)} <Link href={stockHref(t.stockId)}>{t.stockName}</Link>
                </span>
                <span className="muted small">
                  {gbp(Math.abs(t.netCash))} · fee {gbp(t.fee)} · {ago(t.createdAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

/** Where your shorts stand: cost to cover vs cash, the warning line and any call. */
function MarginSummary() {
  const { me, config } = useGame();
  const live = useMyMargin();
  if (!me || !live) return null;
  const ratio = live.cash > 0 ? live.coverCost / live.cash : Number.POSITIVE_INFINITY;
  return (
    <div className="stack">
      <p className="small">
        Covering all your shorts now costs <strong>{gbp(live.coverCost)}</strong> against <strong>{gbp(live.cash)}</strong> cash
        {Number.isFinite(ratio) ? ` (${Math.round(ratio * 100)}%)` : ""}.{" "}
        {live.level === "ok" && <span className="up">You&apos;re fine.</span>}
        {live.level === "warn" && (
          <span className="flag">That&apos;s past the {Math.round(config.shortWarnPct * 100)}% warning line: above 100% you&apos;ll be margin called.</span>
        )}
        {live.level === "call" && <span className="down">That&apos;s more than your cash: you&apos;re short {gbp(live.shortfall)}.</span>}
      </p>
      {me.marginCall && (
        <p className="small">
          Margin called {ago(me.marginCall.calledAt)}. If it isn&apos;t covered by <strong>{formatCloseTime(me.marginCall.deadline)}</strong> (UK time),
          holdings are force-sold, largest first, until the shorts are covered. The rest of your portfolio is left alone.
        </p>
      )}
    </div>
  );
}

/** One holdings row with its unrealised P/L and an expandable value-over-time chart. */
function HoldingRow({ stockId, trades }: { stockId: string; trades: Trade[] }) {
  const { stockById } = useGame();
  const [open, setOpen] = useState(false);
  const s = stockById.get(stockId);
  const pos = positionFromTrades(trades, s?.price ?? 0);

  // Position value over time: step line of (shares held so far × price at each trade).
  const points = useMemo(() => {
    const ordered = [...trades].sort((a, b) => a.createdAt - b.createdAt);
    let held = 0;
    const pts: { t: number; v: number }[] = [];
    for (const t of ordered) {
      held += t.side === "buy" ? t.shares : -t.shares;
      pts.push({ t: t.createdAt, v: Math.max(0, held) * t.priceAfter });
    }
    if (s) pts.push({ t: Date.now(), v: pos.shares * s.price });
    return pts;
  }, [trades, s, pos.shares]);

  if (!s) {
    return (
      <tr>
        <th scope="row">{stockId}</th>
        <td className="num" colSpan={6}>—</td>
      </tr>
    );
  }

  return (
    <>
      <tr>
        <th scope="row">
          <Link href={stockHref(s.id)}>{s.displayName}</Link>
          <span className="cell-sub">{shares(pos.shares)} at {gbp(s.price)}</span>
          <span className="cell-sub">Avg cost {gbp(pos.avgCost)}</span>
        </th>
        <td className="num wide-only">{shares(pos.shares)}</td>
        <td className="num wide-only">{gbp(pos.avgCost)}</td>
        <td className="num wide-only">{gbp(s.price)}</td>
        <td className="num">
          {gbp(pos.marketValue)}
          <span className={`cell-sub ${changeClass(pos.unrealised)}`}>{pos.unrealised >= 0 ? "+" : ""}{gbp(pos.unrealised)}</span>
          <span className={`cell-sub ${changeClass(pos.unrealised)}`}>({pct(pos.unrealisedPct)})</span>
        </td>
        <td className={`num wide-only ${changeClass(pos.unrealised)}`}>
          {pos.unrealised >= 0 ? "+" : ""}{gbp(pos.unrealised)} <span className="small">({pct(pos.unrealisedPct)})</span>
        </td>
        <td className="num">
          <button type="button" className="link small" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            {open ? "Hide" : "Chart"}
          </button>
        </td>
      </tr>
      {open && (
        <tr>
          <td colSpan={7}>
            {points.length < 2 ? (
              <p className="muted small">Not enough trades to chart this holding yet.</p>
            ) : (
              <LineChart
                points={points}
                label={`Your ${s.displayName} position value over time`}
                baseline={pos.costBasis}
                baselineLabel="Cost basis"
                height={180}
                ranges={["1W", "1M"]}
              />
            )}
          </td>
        </tr>
      )}
    </>
  );
}
