"use client";

import { useEffect, useMemo, useState } from "react";
import {
  QUICK_AMOUNT,
  bigScreenRecapText,
  planQuickTrade,
  shortRoom,
  type BigScreenSession,
  type Player,
  type QuickDirection,
  type QuickTradeResult,
  type Stock,
} from "@fsm/shared";
import { Avatar } from "@/components/Avatar";
import { useGame } from "@/components/GameProvider";
import { PostComposer } from "@/components/PostComposer";
import Link from "@/components/ServerLink";
import { api, errorMessage } from "@/lib/api";
import { changeClass, gbp, pct, stockHref } from "@/lib/format";
import { DEFAULT_QUICK_AMOUNT, QUICK_CHIPS, parseQuickAmount, quickLabel, quickResultText, shortGbp } from "@/lib/quick";
import { storageKey } from "@/lib/serverStore";
import { playSound } from "@/lib/sound";

/** Party mode's phone page: a fixed £ amount, and 😀 / 😡 for every stock. */
export default function QuickPage() {
  const { me, party, lastParty, marketReady } = useGame();
  if (!me?.isActive) return <p className="muted">Only players can trade.</p>;
  if (!party) return <PartyOver last={lastParty} />;
  if (!marketReady) return <p className="muted" aria-live="polite">Loading…</p>;
  return <QuickTrade me={me} party={party} />;
}

function PartyOver({ last }: { last: BigScreenSession | null }) {
  return (
    <div className="stack">
      <h1>Quick Trade</h1>
      <div className="card stack">
        <p style={{ margin: 0 }}>{last?.recap ? bigScreenRecapText(last.recap) : "Quick Trade only works while a party is on."}</p>
        <p className="muted small" style={{ margin: 0 }}>You can still trade the normal way, from any stock&apos;s page.</p>
        <div className="row wrap">
          <Link href="/market/" className="button-link">Market</Link>
          <Link href="/portfolio/" className="button-link">Your portfolio</Link>
        </div>
      </div>
    </div>
  );
}

/** The player's amount, remembered on this device for this game. `null` while a custom amount isn't valid yet. */
function useQuickAmount(serverId: string | null) {
  const [text, setText] = useState(String(DEFAULT_QUICK_AMOUNT));
  const [custom, setCustom] = useState(false);
  useEffect(() => {
    if (!serverId) return;
    try {
      const saved = parseQuickAmount(localStorage.getItem(storageKey.quickAmount(serverId)));
      if (saved === null) return;
      setText(String(saved));
      setCustom(!(QUICK_CHIPS as readonly number[]).includes(saved));
    } catch {
      // Storage blocked: start from the default.
    }
  }, [serverId]);
  const amount = parseQuickAmount(text);
  const set = (next: string, isCustom: boolean) => {
    setText(next);
    setCustom(isCustom);
    const valid = parseQuickAmount(next);
    if (valid === null || !serverId) return;
    try {
      localStorage.setItem(storageKey.quickAmount(serverId), String(valid));
    } catch {
      // Not remembered, but it still works.
    }
  };
  return { amount, text, custom, set };
}

interface Tap {
  stockId: string;
  direction: QuickDirection;
}

function QuickTrade({ me, party }: { me: Player; party: BigScreenSession }) {
  const { serverId, stocks, stockById, myStock, myHoldings, myShorts, playerById, config } = useGame();
  const { amount, text, custom, set } = useQuickAmount(serverId);
  // The tap being sent, then the one cooling down. Both apply to every button: the limit is per player.
  const [sending, setSending] = useState<Tap | null>(null);
  const [cooling, setCooling] = useState<(Tap & { until: number }) | null>(null);
  const [now, setNow] = useState(0);
  const [outcome, setOutcome] = useState<Record<string, { result?: QuickTradeResult; error?: string }>>({});

  useEffect(() => {
    if (!cooling) return;
    const tick = () => {
      setNow(Date.now());
      if (Date.now() >= cooling.until) setCooling(null);
    };
    tick();
    const id = window.setInterval(tick, 200);
    return () => window.clearInterval(id);
  }, [cooling]);

  // A fixed order, so a card never moves under a thumb: the TV's stocks first, then the rest by name.
  const cards = useMemo(() => {
    const listed = stocks.filter((s) => s.listed);
    const shown = party.shownStockIds.flatMap((id) => listed.find((s) => s.id === id) ?? []);
    const rest = listed.filter((s) => !party.shownStockIds.includes(s.id)).sort((a, b) => a.displayName.localeCompare(b.displayName));
    return [...shown, ...rest];
  }, [stocks, party.shownStockIds]);

  // The server's own rule for shorts: capital is cash + holdings, exposure is every open short at today's price.
  const room = shortRoom(
    me.cash + (playerById.get(me.uid)?.holdingsValue ?? 0),
    myShorts.reduce((sum, s) => sum + s.shares * (stockById.get(s.stockId)?.price ?? 0), 0),
    config.maxShortExposurePct,
  );

  async function tap(t: Tap) {
    if (amount === null || sending || cooling) return;
    navigator.vibrate?.(15);
    setSending(t);
    try {
      const result = await api.quickTrade({ ...t, amount });
      playSound(t.direction === "up" ? "buy" : "sell");
      setOutcome((o) => ({ ...o, [t.stockId]: { result } }));
      if (party.cooldownSeconds > 0) setCooling({ ...t, until: Date.now() + party.cooldownSeconds * 1000 });
    } catch (err) {
      const details = (err as { details?: { reason?: string; retryInMs?: number } }).details;
      // Tapped from another phone or tab too: just wait it out.
      if (details?.reason === "cooldown" && details.retryInMs) setCooling({ ...t, until: Date.now() + details.retryInMs });
      setOutcome((o) => ({ ...o, [t.stockId]: { error: errorMessage(err) } }));
    } finally {
      setSending(null);
    }
  }

  return (
    <div className="stack">
      <div>
        <h1>Quick Trade</h1>
        <p className="muted small" style={{ margin: 0 }}>😀 if you rate them, 😡 if you don&apos;t. Every tap trades real cash, with no fees.</p>
      </div>
      <fieldset className="quick-amounts">
        <legend>Each tap trades</legend>
        {QUICK_CHIPS.map((c) => (
          <button key={c} type="button" aria-pressed={!custom && amount === c} onClick={() => set(String(c), false)}>£{c}</button>
        ))}
        <button type="button" aria-pressed={custom} onClick={() => set(text, true)}>{custom && amount !== null ? shortGbp(amount) : "Other"}</button>
      </fieldset>
      {custom && (
        <label>
          Your amount (£)
          <input
            type="number"
            inputMode="decimal"
            min={QUICK_AMOUNT.min}
            max={QUICK_AMOUNT.max}
            step="any"
            value={text}
            onChange={(e) => set(e.target.value, true)}
            aria-invalid={amount === null}
          />
          {amount === null && <span className="error small" role="alert">Enter between £{QUICK_AMOUNT.min} and £{QUICK_AMOUNT.max.toLocaleString("en-GB")}.</span>}
        </label>
      )}
      <ul className="quick-list">
        {cards.map((s) => (
          <QuickCard
            key={s.id}
            stock={s}
            startPrice={party.startPrices[s.id] ?? s.price}
            mine={s.id === myStock?.id}
            amount={amount}
            cash={me.cash}
            room={room}
            heldShares={myHoldings.find((h) => h.stockId === s.id)?.shares ?? 0}
            shortShares={myShorts.filter((x) => x.stockId === s.id).reduce((a, x) => a + x.shares, 0)}
            busy={sending !== null || cooling !== null}
            sending={sending?.stockId === s.id ? sending.direction : null}
            coolingDirection={cooling?.stockId === s.id ? cooling.direction : null}
            secondsLeft={cooling ? Math.max(1, Math.ceil((cooling.until - now) / 1000)) : 0}
            outcome={outcome[s.id]}
            onTap={(direction) => tap({ stockId: s.id, direction })}
          />
        ))}
      </ul>
    </div>
  );
}

function QuickCard(p: {
  stock: Stock;
  startPrice: number;
  mine: boolean;
  amount: number | null;
  cash: number;
  room: number;
  heldShares: number;
  shortShares: number;
  busy: boolean;
  sending: QuickDirection | null;
  coolingDirection: QuickDirection | null;
  secondsLeft: number;
  outcome?: { result?: QuickTradeResult; error?: string };
  onTap: (d: QuickDirection) => void;
}) {
  const { stock } = p;
  // The trade being explained. Kept apart from the latest result, so another tap doesn't lose a half-written post.
  const [explaining, setExplaining] = useState<{ tradeId: string; text: string } | null>(null);
  const [posted, setPosted] = useState<string | null>(null);
  const change = p.startPrice > 0 ? stock.price / p.startPrice - 1 : 0;
  const position =
    p.shortShares > 0 ? `You're short ${gbp(p.shortShares * stock.price)}` : p.heldShares > 0 ? `You hold ${gbp(p.heldShares * stock.price)}` : null;
  const result = p.outcome?.result;

  const button = (direction: QuickDirection) => {
    const plan = planQuickTrade({
      direction,
      amount: p.amount ?? QUICK_AMOUNT.min,
      cash: p.cash,
      pool: stock,
      heldShares: p.heldShares,
      shortShares: p.shortShares,
      shortRoom: p.room,
    });
    const label = quickLabel(plan, stock, p.heldShares);
    const blocked = plan.kind === "refused";
    const cooling = p.coolingDirection === direction;
    return (
      <button
        type="button"
        className={`quick-btn ${direction}${blocked ? " blocked" : ""}`}
        disabled={p.busy || blocked || p.amount === null}
        aria-label={`${direction === "up" ? "Up" : "Down"} on ${stock.displayName}: ${label.verb}${label.amount ? ` ${label.amount}` : ""}`}
        title={blocked ? plan.message : undefined}
        onClick={() => p.onTap(direction)}
      >
        <span className="quick-emoji" aria-hidden="true">{direction === "up" ? "😀" : "😡"}</span>
        <span className="quick-label">
          {p.sending === direction ? "Trading…" : cooling ? <>Wait <b>{p.secondsLeft}s</b></> : <>{label.verb}{label.amount && <b>{label.amount}</b>}</>}
        </span>
      </button>
    );
  };

  return (
    <li className="card quick-card">
      <div className="quick-head">
        <Avatar uid={stock.id} name={stock.displayName} size={40} />
        <span className="quick-name">
          <Link href={stockHref(stock.id)} className="strong-link">{stock.displayName}</Link>
          {p.mine && <span className="muted small">That&apos;s you</span>}
        </span>
        <span className="quick-price">
          <strong>{gbp(stock.price)}</strong>
          <span className={changeClass(change)} title="Since the party started">{change > 0.00005 ? "▲" : change < -0.00005 ? "▼" : "■"} {pct(change)}</span>
        </span>
      </div>
      {!p.mine && <div className="quick-buttons">{button("up")}{button("down")}</div>}
      {/* Always there, so a result never pushes the next card's buttons out from under a thumb. */}
      {!p.mine && (
        <p className="quick-foot small">
          <span className="muted">{position ?? "No position"}</span>
          <span role="status">
            {result && <span className={result.kind === "buy" || result.kind === "closeShort" ? "up" : "down"}>{quickResultText(result)}</span>}{" "}
            {result && posted === result.tradeId && <span className="muted">Posted</span>}
            {result && posted !== result.tradeId && !explaining && (
              <button type="button" className="link" onClick={() => setExplaining({ tradeId: result.tradeId, text: quickResultText(result) })}>Say why?</button>
            )}
          </span>
        </p>
      )}
      {p.outcome?.error && <p className="error small" role="alert">{p.outcome.error}</p>}
      {explaining && (
        <div className="stack" style={{ gap: ".4rem" }}>
          <span className="muted small">About: {explaining.text} of {stock.displayName}</span>
          <PostComposer
            key={explaining.tradeId}
            linkedTradeId={explaining.tradeId}
            compact
            onPosted={() => setPosted(explaining.tradeId)}
            onDone={() => setExplaining(null)}
          />
        </div>
      )}
    </li>
  );
}
