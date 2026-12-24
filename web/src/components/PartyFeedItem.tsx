"use client";

import { useId, useState } from "react";
import { collection, limit, orderBy, query, where } from "firebase/firestore";
import type { Trade } from "@fsm/shared";
import { fb } from "@/lib/firebase";
import { ago, changeClass, gbp, pct, stockHref } from "@/lib/format";
import { useQuery } from "@/lib/hooks";
import { groupQuickTrades, type PartySpan } from "@/lib/partyFeed";
import { shortGbp } from "@/lib/quick";
import { usePaths } from "./GameProvider";
import Link from "./ServerLink";

const MAX_TRADES = 1000;

/** One party in the feed: its quick trades, collapsed until you ask. `text` is the recap, once there is one. */
export function PartyFeedItem({ span, text, stockId }: { span: PartySpan; text?: string; stockId?: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const live = span.endedAt === null;
  return (
    <article className="item system party-item">
      <div className="item-head">
        <strong><span aria-hidden="true">🎉</span> {live ? "Party mode is on" : "Party"}</strong>
        <time className="muted small" dateTime={new Date(span.endedAt ?? span.startedAt).toISOString()}>
          {live ? `started ${ago(span.startedAt)}` : ago(span.endedAt!)}
        </time>
      </div>
      <p className="post-text">
        {live
          ? "Quick trades are collected here so they don't bury the feed. Ones with a reason get their own post."
          : (text?.replace(/^🎉\s*/u, "") ?? "The quick trades made at the party.")}
      </p>
      <div>
        <button type="button" className="link" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
          {open ? "Hide quick trades" : "Show quick trades"}
        </button>
      </div>
      <div id={id}>{open && <PartyTrades span={span} stockId={stockId} />}</div>
    </article>
  );
}

function PartyTrades({ span, stockId }: { span: PartySpan; stockId?: string }) {
  const paths = usePaths();
  const q = useQuery<Trade>(
    query(
      collection(fb().db, paths.trades),
      ...(stockId ? [where("stockId", "==", stockId)] : []),
      where("createdAt", ">=", span.startedAt),
      ...(span.endedAt !== null ? [where("createdAt", "<=", span.endedAt)] : []),
      orderBy("createdAt", "desc"),
      limit(MAX_TRADES),
    ),
    [paths.trades, stockId, span.sessionId, span.endedAt],
  );
  const quick = q.data.filter((t) => t.quick && t.bigScreenSessionId === span.sessionId);
  if (q.error) return <p className="error small" role="alert">Couldn&apos;t load the trades: {q.error.message}</p>;
  if (q.loading && quick.length === 0) return <p className="muted small">Loading…</p>;
  if (quick.length === 0) return <p className="muted small">No quick trades{span.endedAt === null ? " yet" : ""}.</p>;
  return (
    <>
      <ul className="party-groups">
        {groupQuickTrades(quick).map((g) => {
          const change = g.from > 0 ? g.to / g.from - 1 : 0;
          return (
            <li key={g.stockId}>
              <div className="row between wrap">
                <Link href={stockHref(g.stockId)} className="strong-link">{g.stockName}</Link>
                <span className="small num">
                  {gbp(g.from)} → {gbp(g.to)} <span className={changeClass(change)}>{pct(change)}</span>
                </span>
              </div>
              <ul className="party-lines small">
                {g.lines.map((l) => (
                  <li key={l.traderId + l.direction}>
                    {l.traderName} <span role="img" aria-label={l.direction === "up" ? "bought" : "sold"}>{l.direction === "up" ? "😀" : "😡"}</span>
                    {l.count > 1 ? ` ×${l.count}` : ""} <span className="muted">{shortGbp(l.cash)}</span>
                  </li>
                ))}
              </ul>
            </li>
          );
        })}
      </ul>
      {q.data.length >= MAX_TRADES && <p className="muted small">Showing the latest {MAX_TRADES.toLocaleString("en-GB")} trades.</p>}
    </>
  );
}
