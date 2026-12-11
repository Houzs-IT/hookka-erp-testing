// ---------------------------------------------------------------------------
// The months-as-rows comparison card of Home Finance v1 ("isMtab"): a glass card
// with a title, a segmented switch for the column set, a header row (Month + three
// columns) and one tappable row per month, latest first. It only lays out values
// the caller already has — no figure is computed here.
// ---------------------------------------------------------------------------
import type { LucideIcon } from "lucide-react";
import { FinSeg } from "./fin-kit";
import { F } from "./fin-format";
import { Info } from "lucide-react";

export type TableCell = { t: string; c?: string };
export type TableRow = {
  key: string;
  m: string;
  cells: TableCell[];
  /** The selected / latest month: tinted with a gold rail and heavier type. */
  cur?: boolean;
  /** A forecast month: dimmed tint and amber figures. */
  fc?: boolean;
  aria?: string;
  onTap?: () => void;
};

const NUM = { fontVariantNumeric: "tabular-nums" } as const;

export function FinTable<K extends string>({ icon: Icon, title, sub, seg, heads, rows, note }: {
  icon: LucideIcon; title: string; sub: string;
  seg: { opts: { k: K; l: string }[]; cur: K; set: (k: K) => void; aria: string };
  heads: string[]; rows: TableRow[]; note?: string;
}) {
  const grid = `52px repeat(${heads.length},minmax(0,1fr))`;
  return (
    <section style={{ borderRadius: 22, padding: 16, background: F.glass, WebkitBackdropFilter: "blur(22px) saturate(170%)", backdropFilter: "blur(22px) saturate(170%)", boxShadow: F.glassSh }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <span style={{ width: 36, height: 36, flex: "none", borderRadius: 11, background: "linear-gradient(145deg,#A08C5B,#6B5C32)", display: "flex", alignItems: "center", justifyContent: "center" }}><Icon size={16} strokeWidth={2} color="#FFFFFF" /></span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 15, fontWeight: 700, letterSpacing: "-.2px", color: F.ink }}>{title}</div>
          <div style={{ fontSize: 12, color: F.muted, marginTop: 1 }}>{sub}</div>
        </div>
      </div>
      <div style={{ height: 1, background: F.line, margin: "12px 0" }} />
      <FinSeg opts={seg.opts} cur={seg.cur} set={seg.set} aria={seg.aria} h={38} />
      <div style={{ marginTop: 10, borderRadius: 14, overflow: "hidden", background: F.card, boxShadow: `0 0 0 1px ${F.line},0 10px 22px -16px rgba(107,92,50,.40)`, ...NUM }}>
        <div style={{ display: "grid", gridTemplateColumns: grid, gap: 6, alignItems: "center", minHeight: 44, padding: "6px 12px", background: F.cream, fontSize: 10, fontWeight: 700, letterSpacing: ".3px", lineHeight: 1.25, color: F.gold, textTransform: "uppercase" }}>
          <span>Month</span>
          {heads.map((h) => <span key={h} style={{ textAlign: "center" }}>{h}</span>)}
        </div>
        {rows.map((r) => (
          <button key={r.key} type="button" onClick={r.onTap} aria-label={r.aria} disabled={!r.onTap}
            style={{ width: "100%", display: "grid", gridTemplateColumns: grid, gap: 6, alignItems: "center", minHeight: 46, padding: "6px 12px", border: "none", borderTop: `1px solid ${F.line}`, background: r.cur ? F.cream : r.fc ? F.paper : "transparent", boxShadow: `inset 3px 0 0 ${r.cur ? F.gold : r.fc ? F.amber : "transparent"}`, fontFamily: "inherit", textAlign: "left", cursor: r.onTap ? "pointer" : "default", color: F.ink }}>
            <span style={{ fontSize: 13, fontWeight: r.cur ? 800 : 600 }}>{r.m}</span>
            {r.cells.map((c, i) => <span key={i} style={{ textAlign: "center", fontSize: 13, fontWeight: r.cur ? 800 : 600, color: r.fc ? F.amber : c.c ?? F.ink, whiteSpace: "nowrap" }}>{c.t}</span>)}
          </button>
        ))}
      </div>
      {note ? (
        <div style={{ display: "flex", alignItems: "flex-start", gap: 6, marginTop: 10, fontSize: 11.5, lineHeight: 1.45, color: F.amber }}>
          <span style={{ flex: "none", display: "flex", height: 17, alignItems: "center" }}><Info size={14} strokeWidth={2} color={F.amber} /></span>
          <span>{note}</span>
        </div>
      ) : null}
    </section>
  );
}
