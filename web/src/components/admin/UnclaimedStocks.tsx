"use client";

import { useMemo, useRef, useState, type FormEvent } from "react";
import { collection, query, where } from "firebase/firestore";
import { TICKER_MAX_LENGTH, claimCode, normaliseTicker, serverPaths, validateTicker, type Registration, type Stock } from "@fsm/shared";
import { api } from "@/lib/api";
import { inviteUrl } from "@/lib/claim";
import { fb } from "@/lib/firebase";
import { gbp, stockHref } from "@/lib/format";
import { useQuery } from "@/lib/hooks";
import { useAction } from "@/lib/useAction";
import { Avatar } from "../Avatar";
import { useGame } from "../GameProvider";
import { PhotoEditor, toSquareJpeg } from "../PhotoEditor";
import Link from "../ServerLink";
import { TickerEditor } from "../TickerEditor";

/**
 * Admin tools for unclaimed stocks: stocks listed for people who have no
 * account. Players only ever see the stock itself (marked "unclaimed").
 */

/** The listed, unclaimed stocks of any server (admins may read every server). */
export function useUnclaimedStocks(serverId: string | null | undefined): Stock[] {
  const q = useQuery<Stock>(
    serverId ? query(collection(fb().db, serverPaths(serverId).stocks), where("ownerId", "==", null)) : null,
    [serverId],
  );
  return useMemo(() => q.data.filter((s) => s.listed).sort((a, b) => a.displayName.localeCompare(b.displayName)), [q.data]);
}

/**
 * The unclaimed stock a sign-up most likely belongs to: the one whose invite
 * link they used, else one trading under the name they registered with.
 */
export function suggestedClaim(reg: Pick<Registration, "displayName" | "claim">, serverId: string, unclaimed: Stock[]): Stock | undefined {
  const invited = reg.claim?.serverId === serverId ? unclaimed.find((s) => s.id === reg.claim!.stockId) : undefined;
  return invited ?? unclaimed.find((s) => s.displayName.toLowerCase() === reg.displayName.trim().toLowerCase());
}

/** "List a new stock for them" or "tie them to this unclaimed stock". `value` is a stock id, or "" for a new stock. */
export function ClaimPicker({ unclaimed, value, onChange, label }: { unclaimed: Stock[]; value: string; onChange: (stockId: string) => void; label: string }) {
  if (unclaimed.length === 0) return null;
  return (
    <label className="inline">
      <span className="sr-only">{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">New stock</option>
        {unclaimed.map((s) => <option key={s.id} value={s.id}>Tie to {s.displayName} (${s.ticker})</option>)}
      </select>
    </label>
  );
}

function CopyInvite({ stock }: { stock: Stock }) {
  const { serverId } = useGame();
  const [copied, setCopied] = useState(false);
  if (!serverId) return null;
  const url = () => inviteUrl(claimCode({ serverId, stockId: stock.id }));
  return (
    <button
      type="button"
      className="link small"
      title="A sign-up link for this person. Their request arrives already matched to this stock; you still approve it."
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(url());
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        } catch {
          window.prompt("Copy this invite link:", url());
        }
      }}
    >
      {copied ? "Copied" : "Copy invite link"}
    </button>
  );
}

/** Admin page panel: list a stock for someone without an account, and manage the ones already listed. */
export function UnclaimedStocks() {
  const { stocks, tickerOf } = useGame();
  const { busy, run, view } = useAction();
  const [name, setName] = useState("");
  const [ticker, setTicker] = useState("");
  const [photo, setPhoto] = useState<string | null>(null);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);

  const unclaimed = stocks.filter((s) => s.ownerId === null && s.listed).sort((a, b) => a.displayName.localeCompare(b.displayName));
  const wanted = normaliseTicker(ticker);
  const tickerCheck = ticker ? validateTicker(ticker) : null;
  const tickerTaken = Boolean(tickerCheck?.ok) && stocks.some((s) => tickerOf(s.id) === wanted);
  const ready = name.trim().length >= 2 && (!tickerCheck || (tickerCheck.ok && !tickerTaken));

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!ready) return;
    run(async () => {
      const res = await api.listUnclaimedStock({ displayName: name.trim(), ...(ticker ? { ticker: wanted } : {}), ...(photo ? { photo } : {}) });
      setName("");
      setTicker("");
      setPhoto(null);
      return `Listed ${res.displayName} as $${res.ticker} at ${gbp(res.listingPrice)}.`;
    });
  }

  function delist(s: Stock) {
    const typed = window.prompt(`Delist ${s.displayName}? Every holder is paid out at the last price and the stock stops trading. This can't be undone. Type "${s.displayName}" to confirm.`);
    if (typed !== s.displayName) return;
    run(async () => {
      const res = await api.delistStock(s.id);
      return `Delisted ${s.displayName}; paid ${res.payouts.length} holder(s).`;
    });
  }

  return (
    <section className="card stack">
      <h2>Unclaimed stocks</h2>
      <p className="muted small">
        List a stock for someone who doesn&apos;t have an account. It trades like any other stock, but pays no CEO bonus and can&apos;t win awards. If
        they sign up, pick <strong>Tie to…</strong> when you approve them: they take the stock over as it stands and start with the usual cash.
      </p>
      {unclaimed.length === 0 ? (
        <p className="muted">None listed.</p>
      ) : (
        <ul className="plain">
          {unclaimed.map((s) => (
            <li key={s.id} className="row between wrap">
              <span className="with-avatar">
                <Avatar uid={s.id} name={s.displayName} />
                <span>
                  <Link href={stockHref(s.id)}>{s.displayName}</Link> <span className="ticker-chip">${tickerOf(s.id)}</span>{" "}
                  <span className="muted small">{gbp(s.price)}</span>
                </span>
              </span>
              <span className="row wrap">
                <Link href={stockHref(s.id)} className="small">Edit name, ticker, photo</Link>
                <CopyInvite stock={s} />
                <button type="button" className="link danger small" disabled={busy} onClick={() => delist(s)}>Delist</button>
              </span>
            </li>
          ))}
        </ul>
      )}

      <form className="stack" onSubmit={submit}>
        <h3>List someone</h3>
        <div className="row wrap">
          <label className="inline">
            Name <input value={name} onChange={(e) => setName(e.target.value)} minLength={2} maxLength={30} required placeholder="Joe Bloggs" />
          </label>
          <label className="inline">
            Ticker{" "}
            <input
              value={ticker}
              onChange={(e) => setTicker(e.target.value.toUpperCase())}
              maxLength={TICKER_MAX_LENGTH + 1}
              placeholder="from name"
              autoCapitalize="characters"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={tickerCheck ? !tickerCheck.ok || tickerTaken : undefined}
              style={{ width: "8rem" }}
            />
          </label>
          <input
            ref={file}
            type="file"
            accept="image/*"
            className="sr-only"
            aria-label="Photo for the new stock"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (!f) return;
              setPhotoError(null);
              try {
                setPhoto(await toSquareJpeg(f));
              } catch (err) {
                setPhotoError(err instanceof Error ? err.message : "Couldn't read that image.");
              }
            }}
          />
          {photo && <img className="avatar" src={photo} alt="" style={{ width: 40, height: 40 }} />}
          <button type="button" onClick={() => file.current?.click()}>{photo ? "Change photo" : "Add a photo"}</button>
          {photo && <button type="button" className="link small" onClick={() => setPhoto(null)}>Remove</button>}
          <button type="submit" className="primary" disabled={busy || !ready}>List stock</button>
        </div>
        {tickerCheck && !tickerCheck.ok && <p className="error small" role="alert">{tickerCheck.error}</p>}
        {tickerTaken && <p className="error small" role="alert">${wanted} is taken.</p>}
        {photoError && <p className="error small" role="alert">{photoError}</p>}
        <p className="muted small">Leave the ticker blank to get one from the name. You can change the name, ticker and photo later from the stock&apos;s page.</p>
      </form>
      {view}
    </section>
  );
}

/** On an unclaimed stock's own page (admins only): its name, ticker, photo and invite link. */
export function UnclaimedStockAdmin({ stock }: { stock: Stock }) {
  const { busy, run, view } = useAction();
  function rename() {
    const next = window.prompt(`New name for ${stock.displayName}:`, stock.displayName);
    if (!next || next.trim() === stock.displayName) return;
    run(async () => {
      const res = await api.renameStock(stock.id, next.trim());
      return `Renamed ${res.from} to ${res.to}.`;
    });
  }
  return (
    <section className="card stack">
      <h2>Unclaimed stock (admin)</h2>
      <p className="muted small">
        Nobody owns this stock yet, so you choose how it looks. When {stock.displayName} signs up, tie them to it from Pending sign-ups and it becomes theirs.
      </p>
      <TickerEditor stock={stock} />
      <PhotoEditor stock={stock} />
      <div className="row wrap">
        <button type="button" disabled={busy} onClick={rename}>Rename</button>
        <CopyInvite stock={stock} />
      </div>
      {view}
    </section>
  );
}
