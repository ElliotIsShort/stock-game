"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { BIG_SCREEN_BOUNDS, bigScreenRecapText, defaultShownStocks, effectiveClosesAt, formatCloseTime, type BigScreenSession, type BigScreenSettings } from "@fsm/shared";
import { api } from "@/lib/api";
import { ago } from "@/lib/format";
import { useAction } from "@/lib/useAction";
import { useNow } from "@/lib/useNow";
import { Avatar } from "../Avatar";
import { useGame } from "../GameProvider";
import Link from "../ServerLink";

const WINDOWS = [1, 5, 15, 30, 60];
const HOURS = [1, 2, 3, 4, 6, 8, 12];
const MAX_SHOWN = BIG_SCREEN_BOUNDS.shownStocks.max;

/** Admin: start a party, change it while it's on, and end it. */
export function BigScreenAdmin() {
  const { lastParty, marketReady } = useGame();
  // Above both forms, so the result of starting or ending one outlives the form it came from.
  const action = useAction();
  // The banner's "Controls" link: this page is long, and its lists load above this section.
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!marketReady || window.location.hash !== "#big-screen") return;
    const id = window.setTimeout(() => ref.current?.scrollIntoView({ block: "start" }), 150);
    return () => window.clearTimeout(id);
  }, [marketReady]);
  return (
    <section className="card stack" id="big-screen" ref={ref}>
      <h2>Big Screen (party mode)</h2>
      {!marketReady ? (
        <p className="muted small">Loading…</p>
      ) : lastParty?.active ? (
        <Running key={lastParty.sessionId} session={lastParty} action={action} />
      ) : (
        <StartForm action={action} />
      )}
      {action.view}
    </section>
  );
}

type Action = ReturnType<typeof useAction>;

function StartForm({ action: { busy, run } }: { action: Action }) {
  const { stocks, state } = useGame();
  const now = useNow(30_000);
  const [settings, setSettings] = useState<BigScreenSettings>(() => ({
    shownStockIds: defaultShownStocks(stocks),
    windowMinutes: BIG_SCREEN_BOUNDS.windowMinutes.default,
    cooldownSeconds: BIG_SCREEN_BOUNDS.cooldownSeconds.default,
  }));
  const [hours, setHours] = useState<number>(BIG_SCREEN_BOUNDS.timeoutHours.default);
  const closesAt = state && now ? effectiveClosesAt(state, now) : null;
  const timeLimit = now ? now + hours * 3_600_000 : null;
  const closeFirst = closesAt !== null && timeLimit !== null && closesAt < timeLimit;

  return (
    <form
      className="stack"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        run(async () => {
          await api.startBigScreen({ ...settings, timeoutHours: hours });
          return "The party's on. Everyone now sees a Quick Trade banner.";
        });
      }}
    >
      <p className="muted small" style={{ margin: 0 }}>
        Everyone gets one-tap 😀 / 😡 trading, there are no trading fees, and Discord stays quiet until a recap at the end. It&apos;s real cash and counts
        towards the week. Open the TV view on a browser signed in as you, then plug it into the TV.
      </p>
      <SettingsFields settings={settings} onChange={setSettings} />
      <label className="inline">
        Ends by itself after{" "}
        <select value={hours} onChange={(e) => setHours(Number(e.target.value))}>
          {HOURS.map((h) => <option key={h} value={h}>{h} hour{h === 1 ? "" : "s"}</option>)}
        </select>
      </label>
      {closeFirst && (
        <p className="small flag" style={{ margin: 0 }}>
          The week closes {formatCloseTime(closesAt)} UK time, so the party will end then. To party for longer, move the close time under Weekly close first.
        </p>
      )}
      <div>
        <button type="submit" className="primary" disabled={busy || settings.shownStockIds.length === 0}>Start the party</button>
      </div>
    </form>
  );
}

function Running({ session, action: { busy, run } }: { session: BigScreenSession; action: Action }) {
  const { party } = useGame();
  useNow(30_000); // keeps "started … ago" fresh
  const saved: BigScreenSettings = { shownStockIds: session.shownStockIds, windowMinutes: session.windowMinutes, cooldownSeconds: session.cooldownSeconds };
  const [draft, setDraft] = useState<BigScreenSettings | null>(null);
  const settings = draft ?? saved;
  const changed: Partial<BigScreenSettings> = {
    ...(settings.shownStockIds.join() !== saved.shownStockIds.join() ? { shownStockIds: settings.shownStockIds } : {}),
    ...(settings.windowMinutes !== saved.windowMinutes ? { windowMinutes: settings.windowMinutes } : {}),
    ...(settings.cooldownSeconds !== saved.cooldownSeconds ? { cooldownSeconds: settings.cooldownSeconds } : {}),
  };
  const dirty = Object.keys(changed).length > 0;

  function end() {
    if (!window.confirm("End the party? Fees come back straight away and the recap goes to the feed and Discord.")) return;
    run(async () => bigScreenRecapText((await api.endBigScreen()).recap));
  }

  return (
    <div className="stack">
      <p style={{ margin: 0 }}>
        {party ? (
          <><strong className="up">The party&apos;s on.</strong> Started {ago(session.startedAt)}. Ends by itself {formatCloseTime(session.endsAt)} UK time.</>
        ) : (
          <><strong>The party&apos;s time is up.</strong> Fees are back on. End it to post the recap now, or it posts by itself within a minute or so.</>
        )}
      </p>
      <div className="row wrap">
        {/* rel="opener" because a PR preview keeps its pretend sign-in per tab, and only an opened tab inherits it. */}
        <Link href="/bigscreen/" target="_blank" rel="opener" className="button-link">Open TV view</Link>
        {party && <Link href="/quick/" className="button-link">Quick Trade</Link>}
        <button type="button" className="danger" disabled={busy} onClick={end}>End party</button>
      </div>
      {party && (
        <form
          className="stack"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            run(async () => {
              await api.updateBigScreen(changed);
              setDraft(null);
              return "Updated.";
            });
          }}
        >
          <SettingsFields settings={settings} onChange={setDraft} />
          <div className="row">
            <button type="submit" className="primary" disabled={busy || !dirty || settings.shownStockIds.length === 0}>Save changes</button>
            {dirty && <button type="button" disabled={busy} onClick={() => setDraft(null)}>Undo</button>}
          </div>
        </form>
      )}
    </div>
  );
}

function SettingsFields({ settings, onChange }: { settings: BigScreenSettings; onChange: (s: BigScreenSettings) => void }) {
  const { stocks } = useGame();
  const { shownStockIds: shown, cooldownSeconds, windowMinutes } = settings;
  const listed = stocks.filter((s) => s.listed).sort((a, b) => a.displayName.localeCompare(b.displayName));
  const full = shown.length >= MAX_SHOWN;
  const b = BIG_SCREEN_BOUNDS.cooldownSeconds;
  return (
    <>
      <fieldset style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
        <legend className="small muted" style={{ padding: 0 }}>
          Stocks on the TV ({shown.length} of {listed.length}{listed.length > MAX_SHOWN ? `, up to ${MAX_SHOWN}` : ""}). Phones can trade every stock.
        </legend>
        <ul className="party-stocks">
          {listed.map((s) => {
            const on = shown.includes(s.id);
            return (
              <li key={s.id}>
                <label className="inline">
                  <input
                    type="checkbox"
                    checked={on}
                    disabled={!on && full}
                    onChange={() => onChange({ ...settings, shownStockIds: on ? shown.filter((id) => id !== s.id) : [...shown, s.id] })}
                  />
                  <Avatar uid={s.id} name={s.displayName} size={24} /> {s.displayName}
                </label>
              </li>
            );
          })}
        </ul>
        {shown.length === 0 && <p className="error small" role="alert">Pick at least one stock.</p>}
      </fieldset>
      <label className="inline">
        Wait between one player&apos;s taps{" "}
        <select value={cooldownSeconds} onChange={(e) => onChange({ ...settings, cooldownSeconds: Number(e.target.value) })}>
          {[...new Set([0, 1, 2, 3, 5, 10, 15, 30, cooldownSeconds])].filter((v) => v >= b.min && v <= b.max).sort((x, y) => x - y).map((v) => (
            <option key={v} value={v}>{v === 0 ? "None" : `${v}s`}</option>
          ))}
        </select>
      </label>
      <label className="inline">
        The TV graph shows the last{" "}
        <select value={windowMinutes} onChange={(e) => onChange({ ...settings, windowMinutes: Number(e.target.value) })}>
          {[...new Set([...WINDOWS, windowMinutes])].sort((x, y) => x - y).map((v) => <option key={v} value={v}>{v} min</option>)}
        </select>
      </label>
    </>
  );
}
