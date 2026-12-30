// ---------------------------------------------------------------------------
// ShipRunway — "what ships, by delivery date" (owner 2026-12-25 22:15:
// 我要看到有什么东西是需要送货的, 根据 delivery date). The pace rule is computed
// once, server-side (src/api/lib/ship-runway.ts); this screen only words and
// groups it. Frame first: titles render instantly, rows shimmer.
// ---------------------------------------------------------------------------
import { useMemo } from "react";
import { Link } from "react-router-dom";
import { useCachedJson } from "@/lib/cached-fetch";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { deptLabel } from "@/lib/status-labels";
import { formatDate } from "@/lib/utils";
import { Truck } from "lucide-react";

type Pace = "READY" | "ON_PACE" | "TIGHT" | "BEHIND" | "NO_DATE";
interface RunwayPiece { poNo: string | null; productCode: string; currentDept: string | null; status: string }
interface RunwayRow {
  soId: string; soNo: string; customer: string; dueDate: string | null;
  pieces: RunwayPiece[]; remainingLeadDays: number; dueInWorkdays: number | null;
  gateDept: string | null; pace: Pace;
}

const PACE_WORDS: Record<Pace, string> = {
  BEHIND: "Behind", TIGHT: "Tight", ON_PACE: "On pace", NO_DATE: "No date", READY: "Ready",
};
const PACE_STYLE: Record<Pace, string> = {
  BEHIND: "bg-[#FDE8E8] text-[#B42318] border-[#F5C6C2]",
  TIGHT: "bg-[#Fef3e2] text-[#B45309] border-[#F5DCB5]",
  ON_PACE: "bg-[#EAF5EC] text-[#15803D] border-[#CBE7D0]",
  NO_DATE: "bg-[#F3F4F6] text-[#6B7280] border-[#E5E7EB]",
  READY: "bg-[#EAF2F5] text-[#0E7490] border-[#CBE2EA]",
};

function whyLine(r: RunwayRow): string | null {
  if (r.pace !== "BEHIND" && r.pace !== "TIGHT") return null;
  const gate = r.gateDept ? deptLabel(r.gateDept) : "the floor";
  const left = `${r.remainingLeadDays} working day${r.remainingLeadDays === 1 ? "" : "s"} of work left`;
  if (r.dueInWorkdays !== null && r.dueInWorkdays < 0) {
    const late = -r.dueInWorkdays;
    return `${late} working day${late === 1 ? "" : "s"} past the date — still at ${gate}; ${left}.`;
  }
  const have = r.dueInWorkdays === null ? "" : ` ${r.dueInWorkdays} before the date`;
  return `Still at ${gate}; ${left},${have ? have + "," : ""} by the Lead Times table.`;
}

/** Monday-of-week key in local time for bucketing. */
function bucketOf(dueDate: string | null, today: string): string {
  if (!dueDate) return "nodate";
  if (dueDate < today) return "overdue";
  if (dueDate === today) return "today";
  const d = new Date(`${dueDate}T00:00:00`);
  const t = new Date(`${today}T00:00:00`);
  const endOfWeek = new Date(t); endOfWeek.setDate(t.getDate() + ((7 - t.getDay()) % 7)); // Sunday
  if (d <= endOfWeek) return "week";
  const endOfNext = new Date(endOfWeek); endOfNext.setDate(endOfWeek.getDate() + 7);
  if (d <= endOfNext) return "nextweek";
  return "later";
}

const BUCKETS: { key: string; title: string }[] = [
  { key: "overdue", title: "Past the delivery date" },
  { key: "today", title: "Due today" },
  { key: "week", title: "This week" },
  { key: "nextweek", title: "Next week" },
  { key: "later", title: "Later" },
  { key: "nodate", title: "No delivery date" },
];

function PieceChips({ pieces }: { pieces: RunwayPiece[] }) {
  const open = pieces.filter((p) => !["COMPLETED", "TRANSFERRED", "CANCELLED"].includes(p.status.toUpperCase()));
  const byDept = new Map<string, number>();
  for (const p of open) {
    const k = p.currentDept ? deptLabel(p.currentDept) : "Not started";
    byDept.set(k, (byDept.get(k) ?? 0) + 1);
  }
  const done = pieces.length - open.length;
  return (
    <div className="flex flex-wrap gap-1.5">
      {done > 0 && <Badge className="text-[11px] bg-[#EAF5EC] text-[#15803D] border-[#CBE7D0]">{done} done</Badge>}
      {[...byDept.entries()].map(([dept, n]) => (
        <Badge key={dept} className="text-[11px] text-[#6B5C32] border-[#E2D9CB] bg-[#FAF7F2]">
          {n > 1 ? `${n} at ` : ""}{dept}
        </Badge>
      ))}
    </div>
  );
}

export function ShipRunwayTab() {
  const { data: resp, loading } = useCachedJson<{ success?: boolean; today?: string; data?: RunwayRow[] }>(
    "/api/planning/runway", 5,
  );
  const rows = useMemo(() => resp?.data ?? [], [resp]);
  const today = resp?.today ?? "";
  const grouped = useMemo(() => {
    const g = new Map<string, RunwayRow[]>();
    for (const r of rows) {
      // Ready orders answer a different question (dispatch), and clutter the
      // runway — they live on the Delivery page. Keep the runway about work.
      if (r.pace === "READY") continue;
      const k = bucketOf(r.dueDate, today);
      g.set(k, [...(g.get(k) ?? []), r]);
    }
    return g;
  }, [rows, today]);
  const behind = rows.filter((r) => r.pace === "BEHIND").length;
  const tight = rows.filter((r) => r.pace === "TIGHT").length;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <Truck className="h-5 w-5 text-[#6B5C32]" />
            Ship by date
            <span className="ml-auto flex items-center gap-2 text-xs font-normal">
              {!resp && loading ? (
                <span className="inline-block h-4 w-40 animate-pulse rounded bg-[#EFEAE3]" />
              ) : (
                <>
                  {behind > 0 && <Badge className={`text-[11px] ${PACE_STYLE.BEHIND}`}>{behind} behind</Badge>}
                  {tight > 0 && <Badge className={`text-[11px] ${PACE_STYLE.TIGHT}`}>{tight} tight</Badge>}
                </>
              )}
            </span>
          </CardTitle>
          <p className="text-xs text-[#6B7280]">
            Every open order against its customer delivery date. Pace = working days to the date
            versus the working days still needed from where each piece sits now, by the Lead Times table.
          </p>
        </CardHeader>
      </Card>

      {!resp && loading && (
        <Card><CardContent className="p-4 space-y-2">
          {[0, 1, 2, 3].map((i) => <div key={i} className="h-12 animate-pulse rounded bg-[#F3EFE9]" />)}
        </CardContent></Card>
      )}

      {resp && BUCKETS.map(({ key, title }) => {
        const list = grouped.get(key) ?? [];
        if (list.length === 0) return null;
        return (
          <Card key={key}>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm text-[#374151]">{title} · {list.length}</CardTitle>
            </CardHeader>
            <CardContent className="divide-y divide-[#F1EDE6] p-0">
              {list.map((r) => (
                <div key={r.soId} className="flex flex-col gap-1.5 px-4 py-3 sm:flex-row sm:items-center sm:gap-3">
                  <div className="flex items-center gap-2 sm:w-64 sm:shrink-0">
                    <Badge className={`text-[11px] shrink-0 ${PACE_STYLE[r.pace]}`}>{PACE_WORDS[r.pace]}</Badge>
                    <Link to={`/sales/${r.soId}`} className="font-medium text-[#1F1D1B] hover:underline truncate">{r.soNo}</Link>
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm text-[#374151]">{r.customer} · {r.pieces.length} piece{r.pieces.length === 1 ? "" : "s"}{r.dueDate ? ` · due ${formatDate(r.dueDate)}` : ""}</p>
                    <div className="mt-1"><PieceChips pieces={r.pieces} /></div>
                    {whyLine(r) && <p className="mt-1 text-xs text-[#B45309]">{whyLine(r)}</p>}
                  </div>
                  {key === "nodate" && (
                    <Link to={`/sales/${r.soId}`} className="text-xs font-semibold text-[#6B5C32] underline underline-offset-4 sm:shrink-0">Set date</Link>
                  )}
                </div>
              ))}
            </CardContent>
          </Card>
        );
      })}

      {resp && rows.filter((r) => r.pace !== "READY").length === 0 && (
        <Card><CardContent className="p-8 text-center text-sm text-[#6B7280]">
          Nothing open — every confirmed order is ready or delivered.
        </CardContent></Card>
      )}
    </div>
  );
}
