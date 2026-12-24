"use client";

import { useEffect, useMemo, useState } from "react";
import { collection, limit as limitTo, onSnapshot, orderBy, query, where, type Query } from "firebase/firestore";
import type { Trade } from "@fsm/shared";
import { fb } from "./firebase";
import { mergeParts, nextPart, tradeParts, type PartySpan, type TradePart } from "./partyFeed";

interface FeedTrades {
  trades: Trade[];
  completeTo: number;
  loading: boolean;
  error: Error | null;
}

function partQuery(path: string, stockId: string | undefined, part: TradePart, limit: number): Query {
  const base = collection(fb().db, path);
  const onStock = stockId ? [where("stockId", "==", stockId)] : [];
  if (part.kind === "party") {
    // Equality filters only, so no composite index is needed. Normal trades at a party are few.
    return query(base, ...onStock, where("bigScreenSessionId", "==", part.span.sessionId), where("quick", "==", false));
  }
  return query(
    base,
    ...onStock,
    ...(part.after !== null ? [where("createdAt", ">", part.after)] : []),
    ...(part.upTo !== null ? [where("createdAt", "<=", part.upTo)] : []),
    orderBy("createdAt", "desc"),
    limitTo(limit),
  );
}

/** The feed's newest trades, live, without the quick trades made at any of `spans` (see lib/partyFeed). */
export function useFeedTrades(path: string, stockId: string | undefined, limit: number, spans: readonly PartySpan[]): FeedTrades {
  const [state, setState] = useState<FeedTrades>({ trades: [], completeTo: Infinity, loading: true, error: null });
  const key = spans.map((s) => `${s.sessionId}:${s.endedAt}`).join();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const parts = useMemo(() => tradeParts(spans), [key]);
  useEffect(() => {
    setState((s) => ({ ...s, loading: true }));
    const loaded: (Trade[] | undefined)[] = parts.map(() => undefined);
    const stops: (() => void)[] = [];
    const openNext = () => {
      const i = nextPart(parts, loaded, limit);
      if (i === null) {
        setState({ ...mergeParts(parts, loaded, limit), loading: false, error: null });
      } else if (i === stops.length) {
        stops.push(
          onSnapshot(
            partQuery(path, stockId, parts[i], limit),
            (snap) => {
              loaded[i] = snap.docs.map((d) => d.data() as Trade);
              openNext();
            },
            (error) => setState((s) => ({ ...s, loading: false, error })),
          ),
        );
      }
    };
    openNext();
    return () => stops.forEach((stop) => stop());
  }, [path, stockId, limit, parts]);
  return state;
}
