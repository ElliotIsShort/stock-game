"use client";

import Link from "@/components/ServerLink";
import { useMemo, useState } from "react";
import { median } from "@fsm/shared";
import { Avatar } from "@/components/Avatar";
import { useGame } from "@/components/GameProvider";
import { changeClass, gbp, pct, shares, stockHref } from "@/lib/format";

type SortKey = "name" | "price" | "change" | "trades";

export default function MarketPage() {
  const { stocks, playerById, myHoldings, me, tickerOf } = useGame();
  const [sort, setSort] = useState<SortKey>("change");

  const rows = useMemo(() => {
    const list = stocks.filter((s) => s.listed).map((s) => ({
      s,
      change: s.weekOpenPrice > 0 ? s.price / s.weekOpenPrice - 1 : 0,
      held: myHoldings.find((h) => h.stockId === s.id)?.shares ?? 0,
      idle: s.ownerId ? (playerById.get(s.ownerId)?.isIdle ?? false) : false,
    }));
    const cmp: Record<SortKey, (a: (typeof list)[0], b: (typeof list)[0]) => number> = {
      name: (a, b) => a.s.displayName.localeCompare(b.s.displayName),
      price: (a, b) => b.s.price - a.s.price,
      change: (a, b) => b.change - a.change,
      trades: (a, b) => b.s.weekTradeCount - a.s.weekTradeCount,
    };
    return list.sort(cmp[sort]);
  }, [stocks, myHoldings, playerById, sort]);

  const med = median(rows.map((r) => r.s.price));

  return (
    <div className="stack">
      <div className="row between">
        <h1>Market</h1>
        <span className="pill">Median price {gbp(med)}</span>
      </div>
      <label className="inline">
        Sort by{" "}
        <select value={sort} onChange={(e) => setSort(e.target.value as SortKey)}>
          <option value="change">Week change</option>
          <option value="price">Price</option>
          <option value="trades">Trades this week</option>
          <option value="name">Name</option>
        </select>
      </label>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">Stock</th>
              <th scope="col" className="num">Price</th>
              <th scope="col" className="num">Week</th>
              <th scope="col" className="num wide-only">Trades</th>
              <th scope="col" className="num wide-only">You hold</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ s, change, held, idle }) => (
              <tr key={s.id} className={idle ? "idle" : undefined}>
                <th scope="row">
                  <span className="with-avatar">
                    <Avatar uid={s.id} name={s.displayName} />
                    <span>
                      <Link href={stockHref(s.id)}>{s.displayName}</Link> <span className="ticker-chip">${tickerOf(s.id)}</span>
                      {s.ownerId !== null && s.ownerId === me?.uid && <span className="muted small"> (you)</span>}
                      {s.ownerId === null && <span className="muted small" title="They haven't joined yet"> · unclaimed</span>}
                      {idle && <span className="muted small"> · idle</span>}
                      {held > 0 && <span className="cell-sub">Hold {shares(held)} · {gbp(held * s.price)}</span>}
                    </span>
                  </span>
                </th>
                <td className="num">{gbp(s.price)}</td>
                <td className={`num ${changeClass(change)}`}>
                  {pct(change)}
                  <span className="cell-sub">{s.weekTradeCount} trade{s.weekTradeCount === 1 ? "" : "s"}</span>
                </td>
                <td className="num wide-only">{s.weekTradeCount}</td>
                <td className="num wide-only">{held > 0 ? `${shares(held)} (${gbp(held * s.price)})` : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length === 0 && <p className="muted">No stocks listed yet.</p>}
    </div>
  );
}
