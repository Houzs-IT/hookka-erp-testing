// ---------------------------------------------------------------------------
// Balance Sheet › Six months: the last six month-ends side by side, newest first,
// under names that stay. Each month is its own /api/accounting/pl read (as the
// desktop's monthly sheet reads them) plus the month before the oldest, for the
// change — seven reads, each with retryStale. The sums are the desktop's
// (bsSides, buildBsMatrix); "Net assets" is the sheet's own fixed + current −
// current liabilities − non-current liabilities. A month that did not balance is
// said. Nothing is plugged or balanced here.
// ---------------------------------------------------------------------------
import { useState } from "react";
import { CloudOff, TriangleAlert } from "lucide-react";
import { useCachedJson } from "@/lib/cached-fetch";
import type { BsMonthEntry } from "@/lib/bs-monthly";
import { bsSides, monthsBefore, netAssets } from "./m-finance-lib";
import { FinBanner, FinSheet, FinSkel, FinState } from "./fin-kit";
import { F, monYear, rm } from "./fin-format";
import { BsDrillSheet } from "./fin-statement";
import { MonthTable, SmallNote } from "./report-kit";
import type { useFlips } from "./report-actions";
import { bsMonthsLadder, flatLadder, type LadderNode } from "./report-ladder";

type Resp = { success?: boolean; data?: { balanceSheet?: BsMonthEntry[] } };

export function BsSixMonths({ end, flips, openMonth }: { end: string; flips: ReturnType<typeof useFlips>; openMonth: (ym: string) => void }) {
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
  const by = Object.fromEntries(ks.map((k, i) => [k, reads[i].data?.success ? reads[i].data?.data?.balanceSheet : undefined]));
  const lost = (r: (typeof reads)[number]) => r.data?.success === false || (!!r.error && !r.data);
  const failed = reads.slice(0, 6).filter(lost);
  const retry = () => { for (const r of reads) if (r.error || r.data?.success === false) r.refresh(); };
  const [at, setAt] = useState<{ id: string; j: number } | null>(null);
  const [drill, setDrill] = useState<{ ym: string; code: string; label: string } | null>(null);

  const net: LadderNode = { id: "net", label: "Net assets", kind: "result", turned: false, kids: [], vals: ks.map((k) => { const e = by[k]; return e?.length ? netAssets(bsSides(e)) : null; }) };
  const nodes = [net, ...bsMonthsLadder(ks, Object.fromEntries(ks.map((k) => [k, by[k]?.length ? by[k] : undefined])))];
  const off = ks.slice(0, 6).map((k) => ({ k, diff: by[k] ? bsSides(by[k]).diff : 0 })).filter((x) => x.diff !== 0);
  const tapOf = (n: LadderNode, j: number): (() => void) | undefined =>
    n.kids.length ? () => setAt({ id: n.id, j })
    : n.code ? () => { setAt(null); setDrill({ ym: ks[j], code: n.code as string, label: `${n.code} · ${n.label}` }); }
    : n.kind === "result" ? () => openMonth(ks[j]) : undefined;
  const atNode = at ? flatLadder(nodes).find((n) => n.id === at.id) : undefined;
  const change = (n: LadderNode, j: number): string | undefined => {
    const v = n.vals[j], p = n.vals[j + 1];
    if (v == null || p == null) return undefined;
    // What we owe is written with a minus: a debt that grew is up, not down.
    const diff = n.turned ? p - v : v - p;
    return diff === 0 ? "No change" : `${diff > 0 ? "▲" : "▼"} ${rm(Math.abs(diff))} since ${monYear(ks[j + 1]).slice(0, 3)}`;
  };

  if (!reads.some((r) => r.data) && !failed.length) return <FinSkel n={1} h={320} />;
  return (
    <>
      {failed.length > 0 ? (
        <FinState icon={CloudOff} bg="#FBE7E3" c={F.neg} t={failed.length === 6 ? "Couldn't load the six months." : `Couldn't load ${failed.length} of the six months.`}
          s={failed.length === 6 ? "The finance service didn't answer." : "Their columns show a dash. The rest are shown."} btn={{ l: "Try again", onTap: retry }} />
      ) : null}
      {off.length ? <FinBanner tone="bad" icon={TriangleAlert} t="Out of balance" s={off.map((x) => `${monYear(x.k)}: difference ${rm(Math.abs(x.diff))}`).join(" · ")} /> : null}
      {failed.length < 6 ? <MonthTable test="bs-months" cols={ks.slice(0, 6).map((k) => ({ key: k, l: monYear(k).slice(0, 3), s: k.slice(0, 4) }))} nodes={nodes} look={flips} onFigure={tapOf} /> : null}
      <SmallNote>Month ends, newest first, in thousands of ringgit; swipe for older months. Tap a figure to see its accounts and the change since the month before.</SmallNote>
      <FinSheet open={!!atNode} onClose={() => setAt(null)} title={atNode?.label ?? ""} sub={at ? `As at ${monYear(ks[at.j])}` : undefined}
        rows={atNode && at ? [
          ...atNode.kids.map((k) => ({ key: k.id, l: k.label, s: change(k, at.j), v: rm(k.vals[at.j]), w: 600, onTap: tapOf(k, at.j) })),
          { key: "total", l: "Total", s: change(atNode, at.j), v: rm(atNode.vals[at.j]), w: 800 },
        ] : null} />
      <BsDrillSheet period={drill?.ym ?? end} account={drill?.code ?? null} orgParam="" label={drill?.label ?? ""} onClose={() => setDrill(null)} />
    </>
  );
}
