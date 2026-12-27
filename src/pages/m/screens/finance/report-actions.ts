// ---------------------------------------------------------------------------
// What the phone reports' ⋯ holds and how their ladders open, apart from
// report-kit.tsx so that file exports components only (react-refresh).
// ---------------------------------------------------------------------------
import { useState } from "react";
import { FileDown, FileSpreadsheet, MoreHorizontal, type LucideIcon } from "lucide-react";
import { exportReportPdf, exportReportXlsx, type Aoa, type PdfExportOpts } from "@/lib/export-report";
import type { HeaderAction } from "./fin-kit";

export type MoreItem = { l: string; s?: string; icon: LucideIcon; on?: boolean; onTap: () => void };
/** The header's ⋯ button. */
export const moreAction = (onTap: () => void): HeaderAction => ({ icon: MoreHorizontal, aria: "More", onTap });

/** How much of the ladder is open, one line per level. */
export const levelItems = (levels: number, cur: number, set: (n: number) => void, icon: LucideIcon): MoreItem[] =>
  Array.from({ length: levels }, (_, i) => i + 1).map((n) => ({
    l: `Level ${n}`, s: n === 1 ? "Main lines only" : n === levels ? "Every account" : `Opened ${n - 1} step${n > 2 ? "s" : ""}`, icon, on: cur === n, onTap: () => set(n),
  }));

export type ReportFile = { file: string; sheet: string; title: string; sub: string; aoa: Aoa; pdf?: PdfExportOpts; moneyFormat?: boolean };
/** PDF and Excel: the computer page's own files (src/lib/finance-report-exports.ts), saved to the phone. */
export const fileItems = (make: (() => ReportFile | null) | null): MoreItem[] => make ? [
  { l: "Download PDF", s: "The same file as on the computer", icon: FileDown, onTap: () => { const f = make(); if (f) void exportReportPdf(`${f.file}.pdf`, f.title, f.sub, f.aoa, f.pdf); } },
  { l: "Download Excel", s: "The same file as on the computer", icon: FileSpreadsheet, onTap: () => { const f = make(); if (f) void exportReportXlsx(`${f.file}.xlsx`, f.sheet, f.aoa, f.moneyFormat ? { moneyFormat: true } : undefined); } },
] : [];

/** Which lines were turned by hand; a level choice starts again. */
export function useFlips(start: number) {
  const [level, setLevelRaw] = useState(start);
  const [flipped, setFlipped] = useState<ReadonlySet<string>>(new Set());
  return {
    level, flipped,
    setLevel: (n: number) => { setLevelRaw(n); setFlipped(new Set()); },
    flip: (id: string) => setFlipped((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; }),
  };
}
