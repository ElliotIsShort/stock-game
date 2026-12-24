import { QUICK_AMOUNT, quoteCloseShort, quoteSell, type Pool, type QuickPlan, type QuickTradeResult } from "@fsm/shared";
import { gbp } from "./format";

/** The amounts offered as one-tap chips on the Quick Trade page. */
export const QUICK_CHIPS = [5, 10, 25, 50] as const;
export const DEFAULT_QUICK_AMOUNT = 10;

/** A typed or stored amount, or null if it's out of bounds. Whole pence. */
export function parseQuickAmount(raw: string | null): number | null {
  if (raw === null || raw.trim() === "") return null;
  const n = Math.round(Number(raw) * 100) / 100;
  return Number.isFinite(n) && n >= QUICK_AMOUNT.min && n <= QUICK_AMOUNT.max ? n : null;
}

/** "£25" for whole pounds, "£12.30" otherwise. */
export function shortGbp(n: number): string {
  const p = Math.round(n * 100);
  return p % 100 === 0 ? `£${(p / 100).toLocaleString("en-GB")}` : gbp(p / 100);
}

/** What a button says it will do: a verb and the £ involved. No amount means it can't be tapped. */
export function quickLabel(plan: QuickPlan, pool: Pool, heldShares: number): { verb: string; amount: string | null } {
  switch (plan.kind) {
    case "buy":
      return { verb: "Buy", amount: shortGbp(plan.cash) };
    case "sell":
      return { verb: plan.shares >= heldShares ? "Sell all" : "Sell", amount: shortGbp(quoteSell(pool, plan.shares, 0).netCash) };
    case "openShort":
      return { verb: "Short", amount: shortGbp((pool.poolCash * plan.shares) / (pool.poolShares + plan.shares)) };
    case "closeShort":
      return { verb: "Buy back", amount: shortGbp(quoteCloseShort(pool, plan.shares, 0).cost) };
    case "refused":
      return { verb: plan.reason === "noCash" ? "No cash" : "Short limit", amount: null };
  }
}

const DONE: Record<QuickTradeResult["kind"], string> = { buy: "Bought", sell: "Sold", openShort: "Shorted", closeShort: "Bought back" };

export function quickResultText(r: Pick<QuickTradeResult, "kind" | "cash">): string {
  return `${DONE[r.kind]} ${shortGbp(r.cash)}`;
}
