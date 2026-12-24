"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useServerRouter } from "@/components/ServerLink";
import { collection, limit, orderBy, query, where } from "firebase/firestore";
import { doc } from "firebase/firestore";
import {
  CONFIG_BOUNDS,
  DEFAULT_RULES,
  closeTimeError,
  effectiveClosesAt,
  formatCloseTime,
  MAX_DEVLOG_TITLE,
  devlogDateFromIso,
  devlogDateToIso,
  prizeSplitText,
  validateDevlogEntry,
  type AuditEntry,
  type DevlogEntry,
  type Bound,
  type GameConfig,
  type Registration,
  type SiteContent,
} from "@fsm/shared";
import { useGame, usePaths } from "@/components/GameProvider";
import { AddExistingUser, Approvals, ServerSelector, ServersPanel } from "@/components/admin/ServerAdmin";
import { BigScreenAdmin } from "@/components/admin/BigScreenAdmin";
import { UnclaimedStocks } from "@/components/admin/UnclaimedStocks";
import { useAction } from "@/lib/useAction";
import { fb } from "@/lib/firebase";
import { useDoc, useQuery } from "@/lib/hooks";
import { api, errorMessage } from "@/lib/api";
import { ago, gbp } from "@/lib/format";
import { formatDevlogDate, useDevlog } from "@/lib/devlog";
import { SimpleMarkdown } from "@/components/SimpleMarkdown";

export default function AdminPage() {
  const { isAdmin, setPreviewAsPlayer, serverId } = useGame();
  const router = useServerRouter();
  if (!isAdmin) return <p className="muted">Admins only.</p>;
  return (
    <div className="stack">
      <div className="row between wrap">
        <h1>Admin</h1>
        {serverId && (
          <button
            type="button"
            title="Hide admin tools and browse as a player. Undo from the banner or the account menu."
            onClick={() => {
              setPreviewAsPlayer(true);
              router.push("/");
            }}
          >
            View as player
          </button>
        )}
      </div>

      {/* Across every server. */}
      <Maintenance />
      <ServersPanel />
      <Approvals />
      <AddExistingUser />
      <DevlogEditor />

      {/* Everything below applies to the selected server. */}
      <ServerSelector />
      {serverId ? (
        <>
          <BigScreenAdmin />
          <Players />
          <UnclaimedStocks />
          <WeeklyClose />
          <DiscordAdmin />
          <ConfigEditor />
          <ContentEditor />
          <Delist />
          <AuditLog />
          <ResetGame />
        </>
      ) : (
        <p className="muted">Create or choose a server to manage its players, settings and weekly close.</p>
      )}
    </div>
  );
}

/** Global kill switch used while upgrading or migrating: every mutation is refused and the UI shows a banner. */
function Maintenance() {
  const { maintenance } = useGame();
  const { busy, run, view } = useAction();
  return (
    <section className={maintenance ? "card stack danger-zone" : "card stack"}>
      <h2>Maintenance mode</h2>
      <p className="muted">
        {maintenance
          ? "ON: trading, posting and every other change is refused, and players see a banner."
          : "Off. Turn it on before an upgrade or data migration so nothing is written in the meantime."}
      </p>
      <div>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            run(async () => {
              await api.setMaintenance(!maintenance);
              return maintenance ? "Maintenance mode is off." : "Maintenance mode is on.";
            })
          }
        >
          {maintenance ? "Turn off" : "Turn on"}
        </button>
      </div>
      {view}
    </section>
  );
}

/** This server's Discord webhook: check the connection and flush the digest. The URL is write-only (set it in the Servers panel). */
function DiscordAdmin() {
  const { config, players, server } = useGame();
  const { busy, run, view } = useAction();
  const linked = players.filter((p) => p.discordId).length;
  return (
    <section className="card stack">
      <h2>Discord</h2>
      <p className="small muted">
        Posts big trades and shorts (at least {Math.round(config.discordBigTradePct * 100)}% of average net worth), listings, bankruptcies,
        all-time highs and lows, price alerts and the weekly close. Routine posts beyond {config.discordMaxPerHour} an hour roll into an hourly digest.
        {config.discordEnabled !== 1 && <strong> Currently switched off in Config.</strong>} {linked} of {players.length} players have linked Discord.
      </p>
      <div className="row wrap">
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            run(async () => {
              const res = await api.testDiscord();
              if (!res.ok) throw new Error(res.error ?? "Discord didn't accept the message.");
              return "Sent. Check your Discord channel.";
            })
          }
        >
          Send test message
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            run(async () => {
              const res = await api.sendDiscordDigest();
              return res.skipped ?? (res.sent ? `Posted a digest of ${res.sent} update(s).` : "Nothing waiting for the digest.");
            })
          }
        >
          Send digest now
        </button>
      </div>
      <p className="small">
        Webhook for this server: <strong>{server?.hasDiscordWebhook ? "set" : "not set"}</strong>.{" "}
        {!server?.hasDiscordWebhook && "Nothing is posted to Discord until it is set; it never falls back to another server's channel."}
      </p>
      <details className="small muted">
        <summary>Setting up the webhook</summary>
        <ol>
          <li>In Discord: channel settings (⚙️) → <strong>Integrations</strong> → <strong>Webhooks</strong> → <strong>New Webhook</strong>. Name it Stonker, then <strong>Copy Webhook URL</strong>.</li>
          <li>In the <strong>Servers</strong> panel above, press <strong>Set webhook</strong> on this server and paste the URL.</li>
          <li>Come back here and press <strong>Send test message</strong>.</li>
        </ol>
        <p>Treat the URL like a password: anyone with it can post to the channel. It&apos;s stored where only the backend can read it, and can&apos;t be shown again.</p>
      </details>
      {view}
    </section>
  );
}

/** Player roster: last online, idle/bankrupt status, and rename. */
function Players() {
  const { players, stockOf, tickerOf } = useGame();
  const { busy, run, view } = useAction();
  const roster = [...players].sort((a, b) => b.lastActiveAt - a.lastActiveAt);

  function unclaim(stockId: string, name: string) {
    const typed = window.prompt(
      `Make ${name}'s stock unclaimed? It stays listed and keeps trading, and ${name} is deactivated (they keep their cash and holdings but can no longer play). Type "${name}" to confirm.`,
    );
    if (typed !== name) return;
    run(async () => {
      await api.unclaimStock(stockId);
      return `${name}'s stock is now unclaimed.`;
    });
  }

  function retick(uid: string, name: string) {
    const current = tickerOf(uid);
    const next = window.prompt(`New ticker for ${name} (2–5 letters):`, current);
    if (!next || next.trim().toUpperCase() === current) return;
    run(async () => {
      const res = await api.setTicker(next.trim(), uid);
      return `${name} now trades as $${res.ticker}.`;
    });
  }

  function rename(uid: string, current: string) {
    const next = window.prompt(`New name for ${current}:`, current);
    if (!next || next.trim() === current) return;
    run(async () => {
      const res = await api.renamePlayer(uid, next.trim());
      return `Renamed ${res.from} to ${res.to}.`;
    });
  }

  return (
    <section className="card">
      <h2>Players</h2>
      {roster.length === 0 && <p className="muted">No players yet.</p>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">Player</th>
              <th scope="col">Last online</th>
              <th scope="col">Status</th>
              <th scope="col"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {roster.map((p) => (
              <tr key={p.uid} className={p.isIdle ? "idle" : undefined}>
                <th scope="row">{p.displayName}</th>
                <td title={new Date(p.lastActiveAt).toLocaleString("en-GB")}>{ago(p.lastActiveAt)}</td>
                <td className="muted small">
                  {!p.isActive ? "deactivated" : p.isIdle ? "idle" : "active"}
                </td>
                <td className="row">
                  <button type="button" className="link small" disabled={busy} onClick={() => rename(p.uid, p.displayName)}>Rename</button>
                  {stockOf(p.uid) && (
                    <button type="button" className="link small" disabled={busy} onClick={() => retick(p.uid, p.displayName)}>
                      Ticker (${tickerOf(p.uid)})
                    </button>
                  )}
                  {stockOf(p.uid)?.listed && (
                    <button type="button" className="link small" disabled={busy} onClick={() => unclaim(stockOf(p.uid)!.id, p.displayName)}>
                      Make unclaimed
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {view}
    </section>
  );
}

/** Edit the Rules page shown to players. */
function ContentEditor() {
  const paths = usePaths();
  const content = useDoc<SiteContent>(doc(fb().db, paths.content), []);
  const [rules, setRules] = useState<string | null>(null);
  const { busy, run, view } = useAction();

  // Seed the editor once content loads (or fall back to the default).
  useEffect(() => {
    if (content.loading) return;
    setRules((r) => (r === null ? (content.data?.rules?.trim() ? content.data.rules : DEFAULT_RULES) : r));
  }, [content.loading, content.data]);

  return (
    <section className="card">
      <h2>Rules</h2>
      <p className="muted small">
        Shown on the Rules page. Use <code># Heading</code>, <code>## Subheading</code> and <code>- bullet</code> lines.
      </p>
      <label>
        Rules
        <textarea rows={10} value={rules ?? ""} onChange={(e) => setRules(e.target.value)} />
      </label>
      <button
        type="button"
        className="primary"
        disabled={busy}
        onClick={() =>
          run(async () => {
            if (rules === null || rules === (content.data?.rules?.trim() ? content.data.rules : DEFAULT_RULES)) return "No changes to save.";
            await api.updateContent({ rules });
            return "Saved the rules.";
          })
        }
      >
        Save rules
      </button>
      {view}
    </section>
  );
}

const todayIso = () => devlogDateToIso(Date.now());

/** Write, edit and delete dev diary entries (the Dev diary page). */
function DevlogEditor() {
  const { entries, loading, legacy } = useDevlog();
  const real = legacy ? [] : entries;
  const [editing, setEditing] = useState<DevlogEntry | null>(null);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [date, setDate] = useState(todayIso);
  const { busy, run, view } = useAction();

  function startEdit(e: DevlogEntry | null) {
    setEditing(e);
    setTitle(e?.title ?? "");
    setBody(e?.body ?? "");
    setDate(e ? devlogDateToIso(e.date) : todayIso());
  }

  function submit(ev: FormEvent) {
    ev.preventDefault();
    const when = devlogDateFromIso(date);
    run(async () => {
      if (when === null) throw new Error("Pick a valid date.");
      const check = validateDevlogEntry(title, body, when);
      if (!check.ok) throw new Error(check.error);
      const saved = await api.saveDevlogEntry({ ...(editing ? { id: editing.id } : {}), title, body, date: when });
      startEdit(null);
      return editing ? `Updated "${saved.title}".` : `Published "${saved.title}".`;
    });
  }

  function remove(e: DevlogEntry) {
    if (!window.confirm(`Delete "${e.title}"? Its text is kept in the audit log.`)) return;
    run(async () => {
      await api.deleteDevlogEntry(e.id);
      if (editing?.id === e.id) startEdit(null);
      return `Deleted "${e.title}".`;
    });
  }

  return (
    <section className="card stack">
      <h2>Dev diary</h2>
      <p className="muted small">
        Each entry is its own update on the Dev diary page, newest first. Players see a dot on their account menu until they&apos;ve read
        the latest one. Use <code>## Subheading</code> and <code>- bullet</code> lines in the body.
      </p>

      {!loading && real.length === 0 && (
        <div className="row wrap">
          <span className="small muted">The page is showing the old one-page change log.</span>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              run(async () => {
                const res = await api.importDevlog();
                return res.added.length ? `Imported ${res.added.length} entries: ${res.added.join(", ")}.` : "Already imported.";
              })
            }
          >
            Import the change log so far
          </button>
        </div>
      )}

      {real.length > 0 && (
        <ul className="plain">
          {real.map((e) => (
            <li key={e.id} className="row between wrap">
              <span>
                <strong>{e.title}</strong> <span className="muted small">{formatDevlogDate(e.date)}</span>
              </span>
              <span className="row">
                <button type="button" className="link small" disabled={busy} onClick={() => startEdit(e)}>Edit</button>
                <button type="button" className="link small danger" disabled={busy} onClick={() => remove(e)}>Delete</button>
              </span>
            </li>
          ))}
        </ul>
      )}

      <form className="stack devlog-form" onSubmit={submit}>
        <h3 className="small muted">{editing ? `Editing "${editing.title}"` : "New entry"}</h3>
        <div className="row wrap">
          <label style={{ flex: "1 1 16rem" }}>
            Title
            <input value={title} maxLength={MAX_DEVLOG_TITLE} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Price alerts are here" />
          </label>
          <label>
            Date
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
        </div>
        <label>
          Body
          <textarea rows={10} value={body} onChange={(e) => setBody(e.target.value)} placeholder={"## What's new\nA sentence or two.\n\n- Or a list\n- Of changes"} />
        </label>
        {body.trim() && (
          <details>
            <summary className="small muted">Preview</summary>
            <div className="devlog-preview">
              <h1>{title || "Untitled"}</h1>
              <SimpleMarkdown text={body} />
            </div>
          </details>
        )}
        <div className="row">
          <button type="submit" className="primary" disabled={busy || !title.trim() || !body.trim()}>
            {editing ? "Save changes" : "Publish entry"}
          </button>
          {editing && <button type="button" disabled={busy} onClick={() => startEdit(null)}>Cancel</button>}
        </div>
      </form>
      {view}
    </section>
  );
}

/** Epoch ms → the browser-local "YYYY-MM-DDTHH:mm" a datetime-local input wants. */
function toLocalInput(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Admin: pick the exact close time. The input is in the browser's timezone; the UK time is echoed back. */
function CloseTimeEditor() {
  const { state } = useGame();
  const { busy, run, view } = useAction();
  const current = state ? effectiveClosesAt(state, Date.now()) : null;
  const [value, setValue] = useState("");
  useEffect(() => {
    if (current !== null) setValue(toLocalInput(current));
  }, [current]);
  const picked = value ? new Date(value).getTime() : Number.NaN;
  const problem = value ? closeTimeError(picked, Date.now()) : null;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        run(async () => {
          const err = closeTimeError(picked, Date.now());
          if (err) throw new Error(err);
          const res = await api.setCloseTime(picked);
          return `Week ${res.week} now closes ${formatCloseTime(res.closesAt)} UK time.`;
        });
      }}
    >
      <p className="small">
        {current !== null ? (
          <>Week {state?.currentWeek} closes <strong>{formatCloseTime(current)}</strong> UK time. After each scheduled close it moves on 7 days.</>
        ) : (
          "No close time yet."
        )}
      </p>
      <div className="row wrap">
        <label>
          New close time (your timezone: {zone})
          <input
            type="datetime-local"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            aria-invalid={problem ? true : undefined}
            aria-describedby="close-time-echo"
            required
          />
        </label>
      </div>
      <p id="close-time-echo" className={problem ? "error small" : "muted small"} aria-live="polite">
        {problem ?? (Number.isFinite(picked) ? `That's ${formatCloseTime(picked)} in UK time (Europe/London).` : "")}
      </p>
      <div className="row">
        <button type="submit" disabled={busy || Boolean(problem) || !Number.isFinite(picked) || picked === current}>
          Set close time
        </button>
      </div>
      {view}
    </form>
  );
}

function WeeklyClose() {
  const { state, config } = useGame();
  const { busy, run, view } = useAction();
  const week = state?.currentWeek ?? 1;
  return (
    <section className="card stack">
      <h2>Weekly close</h2>
      <p className="muted small">
        Snapshots balances, pays allowances and CEO bonuses, tops up pools, splits the {gbp(state?.prizePool ?? 0)} prize pool among the
        top weekly growers ({prizeSplitText(config.prizeSplitPct)}) and stores the report.{" "}
        {state?.lastCloseAt ? `Last close ${ago(state.lastCloseAt)}.` : "Never closed."} The scheduler closes the week within a minute
        of the close time. Closing early by hand leaves the scheduled time unchanged.
      </p>
      <CloseTimeEditor />
      <button
        type="button"
        className="primary"
        disabled={busy}
        onClick={() => {
          if (!window.confirm(`Close week ${week} now? This pays out money and can't be undone.`)) return;
          run(async () => {
            const res = await api.runWeeklyClose(week);
            if (!res.closed) return `Skipped: ${res.reason}`;
            const winners = res.winners ?? [];
            return `Week ${res.week} closed. ${
              winners.length ? `Prize: ${winners.map((w) => `${w.name} ${gbp(w.prizeAmount)}`).join(", ")}.` : "No winner; the prize pool rolls over."
            }`;
          });
        }}
      >
        Close week {week}
      </button>
      {view}
    </section>
  );
}

function ConfigEditor() {
  const { config } = useGame();
  const [draft, setDraft] = useState<Record<string, string>>({});
  const { busy, run, view } = useAction();

  useEffect(() => {
    setDraft(Object.fromEntries(Object.entries(config).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : String(v)])));
  }, [config]);

  function submit(e: FormEvent) {
    e.preventDefault();
    const patch: Record<string, number | number[]> = {};
    for (const key of Object.keys(CONFIG_BOUNDS) as (keyof GameConfig)[]) {
      const raw = draft[key];
      if (raw === undefined) continue;
      const b: Bound = CONFIG_BOUNDS[key];
      const current = config[key];
      if (b.kind === "list") {
        // Blank pieces (e.g. a trailing comma) are dropped; anything non-numeric becomes NaN and the server rejects it.
        const list = raw.split(",").map((s) => s.trim()).filter((s) => s !== "").map(Number);
        const prev = Array.isArray(current) ? current : [];
        if (list.length !== prev.length || list.some((v, i) => v !== prev[i])) patch[key] = list;
      } else {
        const v = Number(raw);
        if (v !== current) patch[key] = v;
      }
    }
    if (Object.keys(patch).length === 0) return;
    run(async () => {
      await api.updateConfig(patch as Partial<GameConfig>);
      return `Saved ${Object.keys(patch).join(", ")}.`;
    });
  }

  return (
    <section className="card">
      <h2>Settings</h2>
      <p className="muted small">Changes apply immediately to new trades and to the next weekly close. Every change is audit-logged.</p>
      <form onSubmit={submit} className="config-grid">
        {(Object.keys(CONFIG_BOUNDS) as (keyof GameConfig)[]).map((key) => {
          const b: Bound = CONFIG_BOUNDS[key];
          const onChange = (value: string) => setDraft({ ...draft, [key]: value });
          return (
            <label key={key}>
              {b.label}
              {b.kind === "list" ? (
                <input
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  value={draft[key] ?? ""}
                  onChange={(e) => onChange(e.target.value)}
                  aria-describedby={`help-${key}`}
                />
              ) : (
                <input
                  type="number"
                  step={b.integer ? 1 : "any"}
                  min={b.min}
                  max={b.max}
                  value={draft[key] ?? ""}
                  onChange={(e) => onChange(e.target.value)}
                  aria-describedby={`help-${key}`}
                />
              )}
              <span id={`help-${key}`} className="muted small">{b.help}</span>
            </label>
          );
        })}
        <button type="submit" className="primary" disabled={busy}>Save settings</button>
      </form>
      {view}
    </section>
  );
}

function Delist() {
  const { players } = useGame();
  const [uid, setUid] = useState("");
  const { busy, run, view } = useAction();
  const active = players.filter((p) => p.isActive).sort((a, b) => a.displayName.localeCompare(b.displayName));
  const target = active.find((p) => p.uid === uid);
  return (
    <section className="card">
      <h2>Delist a player</h2>
      <p className="muted small">
        Only for someone who wants out entirely. Every holder is paid out at the last price, the stock is removed and the account is
        deactivated. Idle players don&apos;t need this. To let someone leave but keep their stock trading, use <strong>Make unclaimed</strong> in
        Players instead.
      </p>
      <div className="row wrap">
        <label className="inline">
          Player{" "}
          <select value={uid} onChange={(e) => setUid(e.target.value)}>
            <option value="">Choose…</option>
            {active.map((p) => <option key={p.uid} value={p.uid}>{p.displayName}</option>)}
          </select>
        </label>
        <button
          type="button"
          className="danger"
          disabled={busy || !target}
          onClick={() => {
            if (!target) return;
            const typed = window.prompt(`This can't be undone. Type "${target.displayName}" to delist them.`);
            if (typed !== target.displayName) return;
            run(async () => {
              const res = await api.delistPlayer(target.uid);
              setUid("");
              return `Delisted ${target.displayName}; paid ${res.payouts.length} holder(s).`;
            });
          }}
        >
          Delist
        </button>
      </div>
      {view}
    </section>
  );
}

function AuditLog() {
  const { playerById, serverId } = useGame();
  const log = useQuery<AuditEntry>(
    query(collection(fb().db, "auditLog"), where("serverId", "==", serverId), orderBy("createdAt", "desc"), limit(50)),
    [serverId],
  );
  return (
    <section className="card">
      <h2>Audit log</h2>
      <p className="muted small">Actions in this server. Global ones (sign-up decisions, maintenance) aren't listed here.</p>
      {log.data.length === 0 && <p className="muted">No admin actions yet.</p>}
      <ul className="plain audit">
        {log.data.map((e, i) => (
          <li key={i}>
            <span className="muted small">{new Date(e.createdAt).toLocaleString("en-GB")}</span>{" "}
            <strong>{playerById.get(e.actorId)?.displayName ?? e.actorId}</strong> {e.action}
            {e.targetId && <> → {playerById.get(e.targetId)?.displayName ?? e.targetId}</>}
            <details>
              <summary className="small">Details</summary>
              <pre>{JSON.stringify(e.details, null, 2)}</pre>
            </details>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ResetGame() {
  const [typed, setTyped] = useState("");
  const { busy, run, view } = useAction();
  const ready = typed === "RESET";
  return (
    <section className="card danger-zone">
      <h2>Reset this server</h2>
      <p className="muted small">
        Puts THIS server's market back to day one (other servers are untouched): deletes every player, stock, holding, trade, post, photo and weekly report, and restarts at
        week 1 with an empty prize pool. Sign-in accounts, admins, settings, its Discord webhook and the audit log are kept. Everyone who was playing and isn't
        in another server goes back to <strong>Pending sign-ups</strong> above, so you just re-approve them and they start fresh with founder cash.
        People who are also in another server stay approved: add them back with <strong>Add an existing user</strong>.
      </p>
      <form
        className="row wrap"
        onSubmit={(e) => {
          e.preventDefault();
          if (!ready || !window.confirm("Really wipe all game data? This can't be undone.")) return;
          run(async () => {
            const res = await api.resetGame(typed);
            setTyped("");
            const total = Object.values(res.deleted).reduce((a, b) => a + b, 0);
            return `Reset done. Deleted ${total} document(s); ${res.requeued} player(s) are waiting for re-approval.`;
          });
        }}
      >
        <label className="inline">
          Type RESET to confirm{" "}
          <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" aria-describedby="reset-help" />
        </label>
        <button type="submit" className="danger" disabled={busy || !ready}>
          {busy ? "Resetting…" : "Reset everything"}
        </button>
      </form>
      <p id="reset-help" className="muted small">Avoid running this while people are trading.</p>
      {view}
    </section>
  );
}
