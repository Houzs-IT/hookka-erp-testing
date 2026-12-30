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
import { PACE_WORDS, byShipDate, piecePlaces, whyLine, type Pace, type RunwayPiece, type RunwayRow } from "@/lib/ship-by";
import { formatDate } from "@/lib/utils";
import { Truck } from "lucide-react";

const PACE_STYLE: Record<Pace, string> = {
  BEHIND: "bg-[#FDE8E8] text-[#B42318] border-[#F5C6C2]",
  TIGHT: "bg-[#Fef3e2] text-[#B45309] border-[#F5DCB5]",
  ON_PACE: "bg-[#EAF5EC] text-[#15803D] border-[#CBE7D0]",
  NO_DATE: "bg-[#F3F4F6] text-[#6B7280] border-[#E5E7EB]",
  READY: "bg-[#EAF2F5] text-[#0E7490] border-[#CBE2EA]",
};

function PieceChips({ pieces }: { pieces: RunwayPiece[] }) {
  const { done, places } = piecePlaces(pieces);
  return (
    <div className="flex flex-wrap gap-1.5">
      {done > 0 && <Badge className="text-[11px] bg-[#EAF5EC] text-[#15803D] border-[#CBE7D0]">{done} done</Badge>}
      {places.map((place) => (
        <Badge key={place} className="text-[11px] text-[#6B5C32] border-[#E2D9CB] bg-[#FAF7F2]">{place}</Badge>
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
  const groups = useMemo(() => byShipDate(rows, today), [rows, today]);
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
            Every open order against its customer delivery date. Behind = a piece is still in a department
            after the day that department should be done: the delivery date minus its days in Lead Times.
          </p>
        </CardHeader>
      </Card>

      {!resp && loading && (
        <Card><CardContent className="p-4 space-y-2">
          {[0, 1, 2, 3].map((i) => <div key={i} className="h-12 animate-pulse rounded bg-[#F3EFE9]" />)}
        </CardContent></Card>
      )}

      {resp && groups.map(({ key, title, rows: list }) => {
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

      {resp && groups.length === 0 && (
        <Card><CardContent className="p-8 text-center text-sm text-[#6B7280]">
          Nothing open — every confirmed order is ready or delivered.
        </CardContent></Card>
      )}
    </div>
  );
}
