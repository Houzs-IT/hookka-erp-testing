// ---------------------------------------------------------------------------
// Balance Sheet › Six months (Home Finance v1): the last six month-ends as rows,
// latest first, with a Summary / Assets / Liabilities column set; tapping a month
// opens every account with its change since the month before. Each month is its
// own /api/accounting/pl read (as the desktop's monthly sheet reads them) plus the
// month before the oldest, for the change — seven reads, each with retryStale.
// The sums are the desktop's (bsSides, buildBsMatrix); "Net assets" is the sheet's
// own fixed + current − current liabilities − non-current liabilities, which is
// what equity must equal when the sheet balances. Nothing is plugged or balanced here.
// ---------------------------------------------------------------------------
import { useState } from "react";
import { CalendarRange, CloudOff } from "lucide-react";
import { useCachedJson } from "@/lib/cached-fetch";
import { buildBsMatrix, BS_SECTIONS, type BsMonthEntry } from "@/lib/bs-monthly";
import { bsSides, monthsBefore, netAssets } from "./m-finance-lib";
import { FinSheet, FinState, type SheetRow } from "./fin-kit";
import { FinTable } from "./fin-table";
import { F, monYear, rm, rmShort } from "./fin-format";

type Resp = { success?: boolean; data?: { balanceSheet?: BsMonthEntry[] } };
type SetKey = "sum" | "ast" | "liab";

const SECTION_TITLE: Record<string, string> = {
  FIXED_ASSET: "Fixed assets", CURRENT_ASSET: "Current assets", CURRENT_LIABILITY: "Current liabilities", EQUITY: "Equity", LONG_TERM_LIABILITY: "Non-current liabilities",
};
const ORDER = ["FIXED_ASSET", "CURRENT_ASSET", "CURRENT_LIABILITY", "LONG_TERM_LIABILITY", "EQUITY"] as const;

export function BsSixMonths({ end }: { end: string }) {
  const ks = [0, 1, 2, 3, 4, 5, 6].map((n) => monthsBefore(end, n)); // newest first; [6] only feeds the change
  const u = (ym: string) => `/api/accounting/pl?period=${ym}`;
  const o = { retryStale: true } as const;
  // Seven fixed reads (one hook per month, in a fixed order).
  const r0 = useCachedJson<Resp>(u(ks[0]), undefined, o);
  const r1 = useCachedJson<Resp>(u(ks[1]), undefined, o);
  const r2 = useCachedJson<Resp>(u(ks[2]), undefined, o);
  const r3 = useCachedJson<Resp>(u(ks[3]), undefined, o);
  const r4 = useCachedJson<Resp>(u(ks[4]), undefined, o);
  const r5 = useCachedJson<Resp>(u(ks[5]), undefined, o);
  const r6 = useCachedJson<Resp>(u(ks[6]), undefined, o);
  const reads = [r0, r1, r2, r3, r4, r5, r6];
  const by = (i: number): BsMonthEntry[] | null => (reads[i].data?.success ? reads[i].data?.data?.balanceSheet ?? null : null);
  // A month that failed to load is marked "!"; when any of the six did, say so and offer a retry for just those reads.
  const failed = reads.slice(0, 6).filter((r) => !!r.error || r.data?.success === false);
  const retry = () => { for (const r of reads) if (r.error || r.data?.success === false) r.refresh(); };
  const [set, setSet] = useState<SetKey>("sum");
  const [sheet, setSheet] = useState<number | null>(null);

  const heads = set === "sum" ? ["Total assets", "Total liabilities", "Net assets"] : set === "ast" ? ["Fixed assets", "Current assets", "Total assets"] : ["Current liabilities", "Non-current", "Equity"];
  const cellsFor = (i: number) => {
    const e = by(i);
    if (!e) return heads.map(() => ({ t: reads[i].error || reads[i].data?.success === false ? "!" : "…", c: F.faint }));
    const s = bsSides(e);
    const v = set === "sum" ? [s.fixed + s.current, s.currentLiab + s.longLiab, netAssets(s)] : set === "ast" ? [s.fixed, s.current, s.fixed + s.current] : [s.currentLiab, s.longLiab, s.equity];
    return v.map((x) => ({ t: rmShort(x), c: x < 0 ? F.neg : F.ink }));
  };
  const lbl = (ym: string) => monYear(ym).slice(0, 3);

  const sheetRows = (i: number): SheetRow[] => {
    const cur = by(i);
    const prev = by(i + 1);
    if (!cur) return [];
    const m = buildBsMatrix([ks[i], ks[i + 1]], { [ks[i]]: cur, [ks[i + 1]]: prev ?? undefined });
    const out: SheetRow[] = [];
    const change = (v: number, pv: number) => (prev ? (v === pv ? "No change" : `${v - pv >= 0 ? "▲ " : "▼ "}${rm(Math.abs(v - pv))} vs ${monYear(ks[i + 1]).slice(0, 3)}`) : undefined);
    for (const sec of ORDER) {
      if (!BS_SECTIONS.includes(sec)) continue;
      const g = m.sections[sec];
      if (!g.rows.length) continue;
      out.push({ key: sec, l: SECTION_TITLE[sec], v: rm(g.totals[0]), vc: g.totals[0] < 0 ? F.neg : undefined, w: 800, s: change(g.totals[0], g.totals[1]) });
      for (const r of g.rows) out.push({ key: `${sec}:${r.accountCode}`, l: r.accountName, v: rm(r.values[0]), vc: r.values[0] < 0 ? F.neg : undefined, w: 500, s: change(r.values[0], r.values[1]) });
    }
    const s = bsSides(cur);
    const sp = prev ? bsSides(prev) : null;
    out.push({ key: "na", l: "Net assets", v: rm(netAssets(s)), w: 800, s: sp ? change(netAssets(s), netAssets(sp)) : undefined });
    return out;
  };

  return (
    <>
      {failed.length > 0 ? (
        <FinState icon={CloudOff} bg="#FBE7E3" c={F.neg} t={failed.length === 6 ? "Couldn't load the six months." : `Couldn't load ${failed.length} of the six months.`}
          s={failed.length === 6 ? "The finance service didn't answer." : "Months marked ! didn't answer. The rest are shown."} btn={{ l: "Try again", onTap: retry }} />
      ) : null}
      <FinTable
        icon={CalendarRange}
        title="Six-month comparison"
        sub={`${monYear(ks[5])} – ${monYear(ks[0])} · month end`}
        seg={{ opts: [{ k: "sum", l: "Summary" }, { k: "ast", l: "Assets" }, { k: "liab", l: "Liabilities" }], cur: set, set: setSet, aria: "Figures shown" }}
        heads={heads}
        rows={[0, 1, 2, 3, 4, 5].map((i) => ({ key: ks[i], m: lbl(ks[i]), cur: i === 0, aria: `${monYear(ks[i])} balance sheet`, cells: cellsFor(i), onTap: by(i) ? () => setSheet(i) : undefined }))}
        note="Amounts in RM at month end (k = thousand, M = million). Tap a month for every account."
      />
      <FinSheet open={sheet !== null} onClose={() => setSheet(null)} title={sheet !== null ? `As at ${monYear(ks[sheet])}` : ""} sub="Every account, with its change since the month before"
        rows={sheet !== null ? sheetRows(sheet) : null} />
    </>
  );
}
