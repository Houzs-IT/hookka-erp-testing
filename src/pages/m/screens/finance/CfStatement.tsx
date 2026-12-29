// ---------------------------------------------------------------------------
// Cash Flow › Full statement: every row of the desktop statement for one month,
// in its own order (sections, groups, lines, the results between them), with the
// Docs and P&L forecasts beside each figure when Forecast is on
// (GET /cashflow-forecast). Level N folds the groups deeper than N; a tap opens
// or folds one; a line opens its payments.
// ---------------------------------------------------------------------------
import { useMemo } from "react";
import { ArrowLeftRight, Info } from "lucide-react";
import { useCachedJson } from "@/lib/cached-fetch";
import { reportStamp } from "@/lib/report-loader";
import { COMPANY } from "@/lib/constants";
import { cfCleanRows, cfColumnIndex } from "./m-finance-lib";
import { FinBanner, FinCard, type Row } from "./fin-kit";
import { F, rm } from "./fin-format";
import type { useFlips } from "./report-actions";

export type CfRow = {
  kind: "section" | "group" | "line" | "subtotal" | "result" | "total" | "bf" | "cf" | "gap";
  label: string;
  depth: number;
  section?: string;
  groupId?: string;
  lineKey?: string;
  values: (number | null)[];
};
type CfCol = { key: string; label: string; accum?: boolean; ym?: string; forecast?: boolean; forecastKind?: "docs" | "pnl"; blank?: boolean };
export type CfData = { period: string; columns: CfCol[]; rows: CfRow[] };
export type CfResp = { success?: boolean; error?: string; builtAt?: string; data?: CfData };

export function CfStatement({ actual, period, forecast, flips, onLine }: { actual: CfData; period: string; forecast: boolean; flips: ReturnType<typeof useFlips>; onLine: (key: string, label: string) => void }) {
  const { data: fcResp, loading: fcLoading } = useCachedJson<CfResp>(forecast ? `/api/accounting/cashflow-forecast?period=${period}` : null);
  const fc = forecast && fcResp?.success ? fcResp.data : undefined;
  const fcFailed = forecast && !fcLoading && !fc;
  // With the forecast on, the forecast payload is the same statement with the forecast columns beside the actual ones.
  const stmt = fc && cfColumnIndex(fc.columns, period) >= 0 ? fc : actual;
  const ci = cfColumnIndex(stmt.columns, period);
  const clean = useMemo(() => cfCleanRows(stmt.rows), [stmt]);

  const isFolded = (r: { groupId?: string; depth: number }) => (r.depth >= flips.level) !== flips.flipped.has(r.groupId ?? "");
  const folded = new Set(clean.filter((r) => r.kind === "group" && r.groupId && isFolded(r)).map((r) => r.groupId as string));
  const hidden = (r: CfRow) => {
    if (!r.groupId) return false;
    const parts = r.groupId.split(">");
    return parts.some((_, i) => { const id = parts.slice(0, i + 1).join(">"); return folded.has(id) && !(r.kind === "group" && id === r.groupId); });
  };

  // The month's forecast columns (Docs, P&L), when on.
  const fcCol = (kind: "docs" | "pnl") => (stmt === fc ? stmt.columns.findIndex((c) => c.forecast && !c.accum && c.forecastKind === kind && (c.ym ?? "") === period && !c.blank) : -1);
  const docsJ = fcCol("docs");
  const pnlJ = fcCol("pnl");
  const fcText = (r: CfRow) => {
    const parts = [docsJ >= 0 && r.values[docsJ] != null ? `Docs ${rm(r.values[docsJ])}` : "", pnlJ >= 0 && r.values[pnlJ] != null ? `P&L ${rm(r.values[pnlJ])}` : ""].filter(Boolean);
    return parts.length ? `Forecast ${parts.join(" · ")}` : undefined;
  };

  const rows: Row[] = clean.filter((r) => !hidden(r)).map((r, i) => {
    const v = r.values[ci] ?? null;
    const band = r.kind === "section";
    const strong = r.kind !== "line" && r.kind !== "group";
    const isGroup = r.kind === "group" && !!r.groupId;
    const canDrill = r.kind === "line" && !!r.lineKey;
    return {
      key: `${r.groupId ?? ""}|${r.label}|${i}`,
      l: r.label,
      v: band ? "" : v === null ? "" : v === 0 ? "-" : rm(v),
      vc: (v ?? 0) < 0 ? F.neg : F.ink,
      v2: stmt === fc && !band ? fcText(r) : undefined,
      v2c: F.teal,
      fs: strong ? 13.5 : r.depth > 1 ? 12.5 : 13,
      w: band ? 800 : strong ? 800 : isGroup ? 700 : 500,
      lc: band ? F.gold : F.ink,
      vw: strong ? 800 : 700,
      pl: 12 + Math.max(0, r.depth - (band ? 0 : 1)) * 16,
      bg: band ? F.cream : r.kind === "cf" ? F.cream : strong ? F.paper : "transparent",
      chev: isGroup,
      open: isGroup && !folded.has(r.groupId as string),
      go: canDrill,
      onTap: isGroup ? () => flips.flip(r.groupId as string) : canDrill ? () => onLine(r.lineKey as string, r.label) : undefined,
    };
  });

  return (
    <>
      {fc && fcResp?.builtAt ? <div data-testid="m-cf-fc-at" style={{ fontSize: 11.5, color: F.muted, textAlign: "right", padding: "0 4px" }}>Forecast computed {reportStamp(fcResp.builtAt)}</div> : null}
      {forecast && fcLoading && !fc ? <FinBanner tone="info" icon={Info} t="Loading the forecast…" s="The actual figures are shown meanwhile." /> : null}
      {fcFailed ? <FinBanner tone="bad" icon={Info} t="Forecast unavailable." s="The forecast could not be loaded; the actual figures are shown." /> : null}
      <FinCard title="Full statement" icon={ArrowLeftRight} sub={COMPANY.HOOKKA.name} head={{ a: "Line", b: "RM" }} rows={rows}
        note={stmt === fc ? "Forecast shows the Docs forecast (open documents) and the P&L forecast for the month." : undefined} test="cf-statement" />
    </>
  );
}
