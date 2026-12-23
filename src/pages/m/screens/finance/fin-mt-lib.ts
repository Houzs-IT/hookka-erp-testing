// ---------------------------------------------------------------------------
// Material Trend on the phone (Home Finance v1, "mtB"): the figures behind the
// screen. Nothing here is the phone's own arithmetic: every amount, plan,
// revenue and percentage comes from src/lib/finance-dashboard-calc.ts (the
// module the desktop's Material Trend card and the Cost Structure card use),
// read off the same /api/accounting/dashboard rows. The only thing added is the
// roll-up over "All materials" (a sum of the per-material figures the desktop
// already shows one by one) and the difference between two displayed values.
// A plan exists for the Spend measure only (the desktop's rule: csForecastAmt
// is keyed on spend), so Purchase and Closing stock never get one.
// ---------------------------------------------------------------------------
import {
  csAmount, csCategories, csForecastAmt, csForecastSales, csLineSales, pctOf,
  type CsLine, type CsMeasure, type DashCalcRow,
} from "../../../../lib/finance-dashboard-calc";

export const MT_MEASURES: { k: CsMeasure; l: string; word: string; spent: string }[] = [
  { k: "spend", l: "Spend", word: "Spend", spent: "spent on materials" },
  { k: "purchase", l: "Purchase", word: "Purchase", spent: "purchased" },
  { k: "closing", l: "Closing", word: "Closing stock", spent: "closing stock" },
];
export const MT_LINES: { k: CsLine; l: string; word: string }[] = [
  { k: "all", l: "All", word: "All lines" },
  { k: "bedframe", l: "Bedframe", word: "Bedframe" },
  { k: "sofa", l: "Sofa", word: "Sofa" },
];

/** Plans exist for Spend only. */
export const mtHasPlan = (meas: CsMeasure): boolean => meas === "spend";

export type MtPoint = {
  key: string;
  /** Material amount for the measure (sen). */
  amount: number;
  /** The plan (sen); null when the measure has none or the desktop sent none. */
  plan: number | null;
  /** Revenue for the line view (sen) and the forecast revenue a plan % divides by. */
  revenue: number;
  planRevenue: number | null;
  /** % of revenue, 2 dp, actual and plan; null when either side is missing. */
  pct: number | null;
  planPct: number | null;
};

/** One point per period. `cat` null = every material ("All materials"). */
export function mtSeries<R extends DashCalcRow & { key: string }>(rows: readonly R[], cat: string | null, meas: CsMeasure, line: CsLine): MtPoint[] {
  const cats = csCategories(rows);
  const use = cat ? [cat] : cats;
  return rows.map((r) => {
    const amount = use.reduce((s, c) => s + csAmount(r, c, meas, line), 0);
    let plan: number | null = null;
    if (mtHasPlan(meas)) for (const c of use) { const f = csForecastAmt(r, c, line); if (f !== null) plan = (plan ?? 0) + f; }
    const revenue = csLineSales(r, line);
    const planRevenue = csForecastSales(r, line);
    return { key: r.key, amount, plan, revenue, planRevenue, pct: pctOf(amount, revenue), planPct: pctOf(plan, planRevenue) };
  });
}

/** Per-material amounts for one period (the Breakdown card). */
export function mtBreakdown(row: DashCalcRow, cats: readonly string[], meas: CsMeasure, line: CsLine): { cat: string; amount: number }[] {
  return cats.map((c) => ({ cat: c, amount: csAmount(row, c, meas, line) }));
}

/** Over plan (spending more than planned) is the bad direction for a cost. */
export const mtOverPlan = (amount: number, plan: number | null): boolean | null => (plan === null ? null : amount > plan);
