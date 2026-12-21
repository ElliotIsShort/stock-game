"use client";

/**
 * The orange bar on every page of a demo build (PR previews): says it's fake,
 * and lets you switch persona, simulate other players trading, or start over.
 */
import { useEffect, useState } from "react";
import { PERSONAS } from "./personas";
import { getSessionUid } from "./session";
import { signInAs } from "./fake/auth";
import { invoke, ready, resetDemo } from "./backend";
import { store } from "./store";

const LABEL = process.env.NEXT_PUBLIC_PREVIEW_LABEL || "local";
const btn = { fontSize: 12, padding: "1px 6px", margin: 0, width: "auto", minHeight: 0, lineHeight: 1.6 } as const;

/** One random trade by a random persona in a random server they play in. */
async function simulateStep(): Promise<string | null> {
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
      if (!stop) timer = setTimeout(run, 3000 + Math.random() * 3000);
    };
    let timer = setTimeout(run, 500);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [simulating]);

  const switchTo = (next: string) => {
    signInAs(next || null);
    window.location.reload();
  };

  return (
    <div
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
      <button type="button" onClick={() => setSimulating((s) => !s)} disabled={!loaded} style={btn} title="Other players make random trades every few seconds">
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
