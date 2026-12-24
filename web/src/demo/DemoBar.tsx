"use client";

/**
 * The orange bar on every page of a demo build (PR previews): says it's fake,
 * and lets you switch persona, simulate other players trading, or start over.
 */
import { useEffect, useRef, useState } from "react";
import { liveSession, partyCode, type BigScreenSession, type QuickTradeResult } from "@fsm/shared";
import { quickResultText } from "@/lib/quick";
import { PERSONAS } from "./personas";
import { getSessionUid } from "./session";
import { signInAs } from "./fake/auth";
import { invoke, ready, resetDemo } from "./backend";
import { store } from "./store";

const LABEL = process.env.NEXT_PUBLIC_PREVIEW_LABEL || "local";
const btn = { fontSize: 12, padding: "1px 6px", margin: 0, width: "auto", minHeight: 0, lineHeight: 1.6 } as const;

/** The game with a party on, if any. */
function liveParty(): string | null {
  const now = Date.now();
  for (const s of store.query({ collection: "servers", filters: [], orders: [] })) {
    if (liveSession(store.get(`${s.path}/meta/bigScreen`) as BigScreenSession | undefined, now)) return s.path.split("/")[1];
  }
  return null;
}

const REASONS = ["He's on fire tonight", "Worst karaoke of the year", "Bought the last round", "Spilled a drink on the dog", "That dance move was illegal", "Actually good at darts??", "Left the party for a kebab"];
const GUESTS = ["Joe Bloggs", "Priya Shah", "Tom Baker"];

/** Now and then someone new scans the TV's QR code and signs up. */
async function guestStep(serverId: string): Promise<string | null> {
  const session = store.get(`servers/${serverId}/meta/bigScreen`) as unknown as BigScreenSession;
  const name = GUESTS.find((g) => !store.get(`registrations/demo-guest-${g}`));
  if (!name) return null;
  await invoke("register", { displayName: name, party: partyCode(serverId, session.sessionId) }, `demo-guest-${name}`);
  return `${name} signed up from the QR code`;
}

/** One random 😀 / 😡 tap at the party. Whoever is still cooling down just misses their turn. */
async function partyStep(serverId: string): Promise<string | null> {
  const pick = <T,>(list: T[]) => list[Math.floor(Math.random() * list.length)];
  const listed = store.query({ collection: `servers/${serverId}/stocks`, filters: [{ field: "listed", op: "==", value: true }], orders: [] });
  const me = getSessionUid();
  // Not the persona you're using: their cooldown is yours to spend.
  const players = store
    .query({ collection: `servers/${serverId}/players`, filters: [{ field: "isActive", op: "==", value: true }], orders: [] })
    .filter((p) => p.data.uid !== me);
  if (!players.length) return null;
  const p = pick(players);
  const stocks = listed.filter((s) => s.data.ownerId !== p.data.uid);
  if (!stocks.length) return null;
  const s = pick(stocks);
  // Each stock leans one way for a while, so the graph has a story instead of noise.
  const lean = Math.sin(Date.now() / 40_000 + s.path.length + String(s.data.displayName).charCodeAt(0));
  const direction = Math.random() < 0.5 + lean * 0.35 ? "up" : "down";
  try {
    if (Math.random() < 0.02) return await guestStep(serverId);
    const res = await invoke<QuickTradeResult>("quickTrade", { serverId, stockId: s.path.split("/").pop(), direction, amount: pick([5, 10, 25, 50]) }, String(p.data.uid));
    if (Math.random() < 0.15) await invoke("createPost", { serverId, text: pick(REASONS), linkedTradeId: res.tradeId }, String(p.data.uid));
    return `${p.data.displayName} ${direction === "up" ? "😀" : "😡"} ${s.data.displayName}: ${quickResultText(res)}`;
  } catch {
    return null;
  }
}

/** One random trade by a random persona in a random server they play in. */
async function simulateStep(): Promise<string | null> {
  const partyServer = liveParty();
  if (partyServer) return partyStep(partyServer);
  const players = store.query({ collection: "players", group: true, filters: [{ field: "isActive", op: "==", value: true }], orders: [] });
  if (!players.length) return null;
  const p = players[Math.floor(Math.random() * players.length)];
  const [, serverId, , uid] = p.path.split("/");
  const name = String(p.data.displayName ?? uid);
  const stocks = store
    .query({ collection: `servers/${serverId}/stocks`, filters: [{ field: "listed", op: "==", value: true }], orders: [] })
    .filter((s) => s.data.ownerId !== uid);
  if (!stocks.length) return null;
  const holdings = store
    .query({ collection: `servers/${serverId}/holdings`, filters: [{ field: "uid", op: "==", value: uid }], orders: [] })
    .map((h) => h.data as { stockId: string; shares: number })
    .filter((h) => h.shares > 0.001);
  const cash = Number(p.data.cash ?? 0);
  try {
    if (holdings.length && (Math.random() < 0.45 || cash < 5)) {
      const h = holdings[Math.floor(Math.random() * holdings.length)];
      await invoke("trade", { serverId, stockId: h.stockId, side: "sell", amount: Math.round(h.shares * (0.2 + Math.random() * 0.6) * 10000) / 10000 }, uid);
      return `${name} sold`;
    }
    if (cash < 5) return null;
    const s = stocks[Math.floor(Math.random() * stocks.length)];
    await invoke("trade", { serverId, stockId: s.path.split("/").pop(), side: "buy", amount: Math.round(cash * (0.05 + Math.random() * 0.12) * 100) / 100 }, uid);
    return `${name} bought ${String(s.data.displayName ?? "")}`;
  } catch {
    return null;
  }
}

export default function DemoBar() {
  const [uid, setUid] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [simulating, setSimulating] = useState(false);
  const [last, setLast] = useState<string | null>(null);

  useEffect(() => {
    setUid(getSessionUid());
    ready.then(() => setLoaded(true), () => setLoaded(true));
  }, []);

  useEffect(() => {
    if (!simulating) return;
    let stop = false;
    const run = async () => {
      if (stop) return;
      const what = await simulateStep();
      if (what) setLast(what);
      if (!stop) timer = setTimeout(run, liveParty() ? 700 + Math.random() * 900 : 3000 + Math.random() * 3000);
    };
    let timer = setTimeout(run, 500);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [simulating]);

  // Full-window pages (the TV) start below the bar.
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = bar.current!;
    const ro = new ResizeObserver(() => document.documentElement.style.setProperty("--demobar-h", `${el.offsetHeight}px`));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const switchTo = (next: string) => {
    signInAs(next || null);
    window.location.reload();
  };

  return (
    <div
      ref={bar}
      role="region"
      aria-label="Demo controls"
      style={{
        background: "#f97316",
        color: "#1a0d00",
        fontSize: 12,
        fontWeight: 600,
        padding: "4px 8px",
        display: "flex",
        flexWrap: "wrap",
        gap: 6,
        alignItems: "center",
        justifyContent: "center",
        position: "relative",
        zIndex: 1000,
      }}
    >
      <span>DEMO · {LABEL}</span>
      <select value={uid ?? ""} onChange={(e) => switchTo(e.target.value)} style={btn} aria-label="Demo persona">
        <option value="">Signed out</option>
        {PERSONAS.map((p) => (
          <option key={p.uid} value={p.uid}>
            {p.name}
            {p.admin ? " (admin)" : ""}
          </option>
        ))}
      </select>
      <button type="button" onClick={() => setSimulating((s) => !s)} disabled={!loaded} style={btn} title="Other players make random trades every few seconds (faster during a party)">
        {simulating ? "■ Stop" : "▶ Activity"}
      </button>
      <button type="button" onClick={() => resetDemo()} style={btn} title="Throw away changes and rebuild the fake game">
        Reset
      </button>
      {!loaded && <span>Building the fake game…</span>}
      {simulating && last && <span style={{ fontWeight: 400, flexBasis: "100%", textAlign: "center" }}>{last}</span>}
    </div>
  );
}
