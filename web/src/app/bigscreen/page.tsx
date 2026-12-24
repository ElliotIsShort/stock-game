"use client";

import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { collection, limit, orderBy, query, where } from "firebase/firestore";
import { partyCode, type BigScreenRecap, type BigScreenSession, type Post, type Trade } from "@fsm/shared";
import { Avatar } from "@/components/Avatar";
import { useGame, usePaths } from "@/components/GameProvider";
import Link from "@/components/ServerLink";
import { QrCode } from "@/components/tv/QrCode";
import { TvChart, type TvSeries } from "@/components/tv/TvChart";
import { partyUrl } from "@/lib/claim";
import { fb } from "@/lib/firebase";
import { changeClass, gbp, pct } from "@/lib/format";
import { useQuery } from "@/lib/hooks";
import { assignSlots, bigMove, slotStyle, summaryDirection } from "@/lib/tv";
import { useNow } from "@/lib/useNow";

/**
 * The TV. Opened on a browser signed in as an admin; nothing to click once it's
 * running. Shell gives it the whole window, with none of the site around it.
 */
export default function BigScreenPage() {
  const { isAdmin, party, lastParty, marketReady } = useGame();
  let body;
  if (!isAdmin) body = <Message title="Admins only" text="The TV view opens for the admin running the party." back={{ href: "/", label: "Back to the feed" }} />;
  else if (!marketReady) body = <Message title="Loading…" />;
  else if (party) body = <Live key={party.sessionId} party={party} />;
  else if (lastParty?.active) body = <Message title="That's time!" text="Adding up the results…" />;
  else if (lastParty?.recap) body = <Results recap={lastParty.recap} />;
  else body = <Message title="No party on" text="Start one from the Admin page and this screen comes to life." />;
  return <div className="tv">{body}</div>;
}

function Message({ title, text, back = { href: "/admin/", label: "Back to Admin" } }: { title: string; text?: string; back?: { href: string; label: string } }) {
  return (
    <main className="tv-message">
      <h1>{title}</h1>
      {text && <p>{text}</p>}
      <Link href={back.href}>{back.label}</Link>
    </main>
  );
}

/** Keep the TV from dozing off. Browsers without it just follow their own settings. */
function useWakeLock() {
  useEffect(() => {
    let lock: WakeLockSentinel | null = null;
    let gone = false;
    const take = () => {
      if (document.visibilityState !== "visible") return;
      navigator.wakeLock?.request("screen").then(
        (l) => (gone ? void l.release() : (lock = l)),
        () => undefined,
      );
    };
    take();
    document.addEventListener("visibilitychange", take); // the browser drops it whenever the tab is hidden
    return () => {
      gone = true;
      document.removeEventListener("visibilitychange", take);
      void lock?.release().catch(() => undefined);
    };
  }, []);
}

function Live({ party }: { party: BigScreenSession }) {
  const { serverId, stockById, photoOf } = useGame();
  const paths = usePaths();
  const db = fb().db;
  const windowMs = party.windowMinutes * 60_000;
  useWakeLock();

  // Everything since the window's start when this opened; after that new trades just arrive.
  const from = useMemo(() => Math.max(party.startedAt, Date.now() - windowMs), [party.startedAt, windowMs]);
  const tradesQ = useQuery<Trade>(query(collection(db, paths.trades), where("createdAt", ">=", from), orderBy("createdAt", "asc")), [from]);
  const postsQ = useQuery<Post>(query(collection(db, paths.posts), where("createdAt", ">=", party.startedAt), orderBy("createdAt", "desc"), limit(40)), [party.startedAt]);
  // What has scrolled off the left isn't needed any more (a minute's slack for the edge of the window).
  const cutoff = Date.now() - windowMs - 60_000;
  const trades = tradesQ.data.length && tradesQ.data[0].createdAt < cutoff ? keepRecent(tradesQ.data, cutoff) : tradesQ.data;

  const slotsRef = useRef<Map<string, number>>(new Map());
  const shown = party.shownStockIds.filter((id) => stockById.get(id)?.listed);
  slotsRef.current = assignSlots(slotsRef.current, shown);
  const series: TvSeries[] = shown.map((id) => {
    const s = stockById.get(id)!;
    return { id, name: s.displayName, slot: slotsRef.current.get(id)!, price: s.price, photo: photoOf(id) };
  });
  const toast = useToasts(party, series, trades, postsQ.data, !postsQ.loading);

  return (
    <main className="tv-live">
      <header className="tv-head">
        <span className="tv-brand"><span aria-hidden="true">📈</span> Stonker</span>
        <span className="tv-tag">Party mode</span>
        <span className="tv-muted">No fees all night</span>
        <Clock />
        <FullScreen />
      </header>
      <section className="tv-graph" aria-label="Prices">
        {series.length ? <TvChart series={series} trades={trades} startedAt={party.startedAt} windowMs={windowMs} /> : <p className="tv-muted">No stocks to show. Pick some on the Admin page.</p>}
      </section>
      <Movers series={series} startPrices={party.startPrices} />
      <Posts posts={postsQ.data} sessionId={party.sessionId} />
      <section className="tv-join">
        <QrCode text={partyUrl(partyCode(serverId!, party.sessionId))} label="QR code to join in" />
        <p><strong>Join in</strong><span className="tv-muted">Scan to trade, or to get your own stock listed</span></p>
      </section>
      <div className="tv-toasts" role="status">{toast && <div key={toast.id} className={`tv-toast ${toast.tone}`}>{toast.text}</div>}</div>
    </main>
  );
}

/** Trades since `cutoff`, plus each stock's last one before it (its line starts from there). */
function keepRecent(trades: Trade[], cutoff: number): Trade[] {
  const recent = trades.filter((t) => t.createdAt >= cutoff);
  const before = new Map<string, Trade>();
  for (const t of trades) if (t.createdAt < cutoff) before.set(t.stockId, t);
  return [...before.values(), ...recent];
}

function Clock() {
  const now = useNow(1000);
  return <time className="tv-clock">{now ? new Date(now).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) : ""}</time>;
}

/** Shows only while the mouse is moving, then gets out of the way along with the pointer. */
function FullScreen() {
  const [active, setActive] = useState(true);
  useEffect(() => {
    let id = window.setTimeout(() => setActive(false), 4000);
    const wake = () => {
      setActive(true);
      window.clearTimeout(id);
      id = window.setTimeout(() => setActive(false), 4000);
    };
    window.addEventListener("pointermove", wake);
    window.addEventListener("keydown", wake);
    return () => {
      window.clearTimeout(id);
      window.removeEventListener("pointermove", wake);
      window.removeEventListener("keydown", wake);
    };
  }, []);
  useEffect(() => {
    document.documentElement.classList.toggle("tv-idle", !active);
    return () => document.documentElement.classList.remove("tv-idle");
  }, [active]);
  return (
    <span className="tv-controls">
      <button
        type="button"
        onClick={() => {
          if (document.fullscreenElement) void document.exitFullscreen();
          else void document.documentElement.requestFullscreen?.().catch(() => undefined);
        }}
      >
        Full screen
      </button>
      <Link href="/admin/" className="button-link">Admin</Link>
    </span>
  );
}

/** Everyone's change since the party started, biggest riser first. Rows glide when the order changes. */
function Movers({ series, startPrices }: { series: TvSeries[]; startPrices: Record<string, number> }) {
  const rows = series.map((s) => {
    const start = startPrices[s.id] ?? s.price;
    return { s, change: start > 0 ? s.price / start - 1 : 0 };
  });
  const rank = new Map([...rows].sort((a, b) => b.change - a.change || a.s.name.localeCompare(b.s.name)).map((r, i) => [r.s.id, i]));
  return (
    <section className="tv-movers" style={{ "--n": Math.max(1, rows.length) } as CSSProperties}>
      <h2>Since the party started</h2>
      <ol>
        {rows.map(({ s, change }) => {
          const style = slotStyle(s.slot);
          const dir = changeClass(change);
          return (
            <li key={s.id} style={{ "--i": rank.get(s.id) } as CSSProperties}>
              <span className="tv-key" style={{ borderTopColor: style.color, borderTopStyle: style.dashed ? "dashed" : "solid" }} aria-hidden="true" />
              <Avatar uid={s.id} name={s.name} size={32} />
              <span className="tv-name">{s.name}</span>
              <span className="tv-num">{gbp(s.price)}</span>
              <span className={`tv-num tv-change ${dir}`}>{dir === "up" ? "▲" : dir === "down" ? "▼" : "■"} {pct(Math.abs(change)).replace("+", "")}</span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function Posts({ posts, sessionId }: { posts: Post[]; sessionId: string }) {
  // Other system posts (bankruptcies, margin calls) aren't party chat.
  const shown = posts.filter((p) => !p.system || (p.party?.event === "ipo" && p.party.sessionId === sessionId));
  return (
    <section className="tv-posts">
      <h2>What people are saying</h2>
      {shown.length === 0 && <p className="tv-muted">Tap “Say why?” after a trade and it shows up here.</p>}
      <ul>
        {shown.slice(0, 12).map((p) => {
          const dir = summaryDirection(p.linkedTradeSummary, p.authorName);
          return (
            <li key={p.id}>
              {p.system ? (
                <strong>{p.text}</strong>
              ) : (
                <>
                  <span className="tv-who">
                    <Avatar uid={p.authorId} name={p.authorName} size={28} />
                    <strong>{p.authorName}</strong>
                    {p.taggedName && <> {dir === "up" ? "😀" : dir === "down" ? "😡" : "on"} <strong>{p.taggedName}</strong></>}
                  </span>
                  <span className="tv-text">{p.text}</span>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

interface Toast {
  id: string;
  text: string;
  tone: "news" | "up" | "down";
}

/** IPO requests and big moves, one at a time. */
function useToasts(party: BigScreenSession, series: TvSeries[], trades: Trade[], posts: Post[], ready: boolean): Toast | null {
  const [queue, setQueue] = useState<Toast[]>([]);
  const seen = useRef<Set<string> | null>(null);
  const shouted = useRef(new Map<string, number>());

  useEffect(() => {
    if (!ready) return;
    const ipos = posts.filter((p) => p.party?.event === "ipo" && p.party.sessionId === party.sessionId);
    const first = seen.current === null;
    seen.current ??= new Set();
    // On opening, what already happened is in the list, not worth a fanfare.
    const fresh = ipos.filter((p) => !seen.current!.has(p.id));
    for (const p of ipos) seen.current.add(p.id);
    if (!first && fresh.length) setQueue((q) => [...q, ...fresh.map((p): Toast => ({ id: p.id, text: p.text, tone: "news" }))]);
  }, [posts, ready, party.sessionId]);

  useEffect(() => {
    const now = Date.now();
    const next: Toast[] = [];
    for (const s of series) {
      const move = bigMove(trades, s.id, now, s.price);
      if (move === null || now - (shouted.current.get(s.id) ?? 0) < 60_000) continue;
      shouted.current.set(s.id, now);
      next.push({ id: `${s.id}-${now}`, tone: move > 0 ? "up" : "down", text: `${move > 0 ? "🚀" : "💥"} ${s.name} is ${move > 0 ? "up" : "down"} ${pct(Math.abs(move)).replace("+", "")} in a minute` });
    }
    if (next.length) setQueue((q) => [...q, ...next].slice(0, 5));
    // Only a trade can cause a move.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trades]);

  const current = queue[0] ?? null;
  useEffect(() => {
    if (!current) return;
    const id = window.setTimeout(() => setQueue((q) => q.slice(1)), 6000);
    return () => window.clearTimeout(id);
  }, [current]);
  return current;
}

/** After the party: the recap, big enough to read out. */
function Results({ recap }: { recap: BigScreenRecap }) {
  useWakeLock();
  const { topRiser, topFaller, mostTraded, mostActive } = recap;
  return (
    <main className="tv-results">
      <header>
        <h1>The party&apos;s over</h1>
        <p className="tv-muted">{recap.totalTrades.toLocaleString("en-GB")} trades worth {gbp(recap.totalVolume)}</p>
      </header>
      <div className="tv-awards">
        {topRiser && <Award label="Biggest riser" uid={topRiser.stockId} name={topRiser.name} detail={`▲ ${pct(topRiser.change).replace("+", "")}`} tone="up" />}
        {topFaller && <Award label="Biggest faller" uid={topFaller.stockId} name={topFaller.name} detail={`▼ ${pct(Math.abs(topFaller.change)).replace("+", "")}`} tone="down" />}
        {mostTraded && <Award label="Most traded" uid={mostTraded.stockId} name={mostTraded.name} detail={`${mostTraded.trades} trades`} />}
        {mostActive && <Award label="Busiest trader" uid={mostActive.uid} name={mostActive.name} detail={`${mostActive.trades} trades`} />}
      </div>
      <table>
        <thead>
          <tr><th scope="col">Stock</th><th scope="col">Start</th><th scope="col">End</th><th scope="col">Change</th><th scope="col">Low</th><th scope="col">High</th><th scope="col">Trades</th></tr>
        </thead>
        <tbody>
          {recap.stocks.map((s) => (
            <tr key={s.stockId}>
              <th scope="row"><span className="with-avatar"><Avatar uid={s.stockId} name={s.name} size={30} /> {s.name}</span></th>
              <td>{gbp(s.startPrice)}</td>
              <td>{gbp(s.endPrice)}</td>
              <td className={changeClass(s.change)}>{pct(s.change)}</td>
              <td>{gbp(s.low)}</td>
              <td>{gbp(s.high)}</td>
              <td>{s.trades}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  );
}

function Award({ label, uid, name, detail, tone }: { label: string; uid: string; name: string; detail: string; tone?: "up" | "down" }) {
  return (
    <div className="tv-award">
      <span className="tv-muted">{label}</span>
      <Avatar uid={uid} name={name} size={72} />
      <strong>{name}</strong>
      <span className={`tv-num ${tone ?? ""}`}>{detail}</span>
    </div>
  );
}
