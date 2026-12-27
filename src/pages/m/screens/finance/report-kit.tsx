// ---------------------------------------------------------------------------
// The phone reports' parts (owner 2026-12-27: one look for every report on the
// phone). One or two drop-downs on top, a card with the main figure, lines that
// open, and a table of months that swipes under a name column that stays. What
// is used less often sits behind the header's ⋯. They draw what they are given:
// the figures come from the server through report-ladder.ts.
// Sizes: main figure 26, lines 13.5, small text 11.5; a tap target is 44 high.
// ---------------------------------------------------------------------------
import { useState, type CSSProperties, type ReactNode } from "react";
import { Check, ChevronDown, ChevronRight } from "lucide-react";
import { FinSheet, type SheetRow } from "./fin-kit";
import { F, rm } from "./fin-format";
import type { MoreItem } from "./report-actions";
import { fig, figSigned, isOpen, shareOfLargest, thousands, type LadderNode } from "./report-ladder";

const NUM: CSSProperties = { fontVariantNumeric: "tabular-nums" };
const CARD: CSSProperties = { borderRadius: 18, background: F.card, boxShadow: `0 0 0 1px ${F.line}`, overflow: "hidden" };
const PLAIN: CSSProperties = { border: "none", background: "none", fontFamily: "inherit", color: "inherit", textAlign: "left", cursor: "pointer" };

// ---- drop-downs ----------------------------------------------------------------
/** One or two wide buttons that open a sheet: the period and what is shown. */
export function PickRow({ picks }: { picks: { l: string; aria: string; onTap: () => void }[] }) {
  return (
    <div style={{ display: "flex", gap: 8 }}>
      {picks.map((p) => (
        <button key={p.aria} type="button" aria-label={`${p.aria}: ${p.l}`} aria-haspopup="dialog" onClick={p.onTap}
          style={{ ...PLAIN, flex: 1, minWidth: 0, height: 44, padding: "0 14px", borderRadius: 12, background: F.card, boxShadow: `0 0 0 1px ${F.line}`, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, fontSize: 14, fontWeight: 700 }}>
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.l}</span>
          <ChevronDown size={16} strokeWidth={2.2} color={F.muted} style={{ flex: "none" }} />
        </button>
      ))}
    </div>
  );
}

export type PickGroup = { key: string; label?: string; opts: { k: string; l: string }[] };
/** The drop-down's sheet: choices in groups, taken over by Show. `groups` may depend on what is chosen so far. */
export function PickSheet({ open, onClose, title, value, groups, onShow }: {
  open: boolean; onClose: () => void; title: string; value: Record<string, string>;
  groups: (chosen: Record<string, string>) => PickGroup[]; onShow: (chosen: Record<string, string>) => void;
}) {
  return (
    <FinSheet open={open} onClose={onClose} title={title}>
      {open ? <PickBody value={value} groups={groups} onShow={(v) => { onShow(v); onClose(); }} /> : null}
    </FinSheet>
  );
}
function PickBody({ value, groups, onShow }: { value: Record<string, string>; groups: (chosen: Record<string, string>) => PickGroup[]; onShow: (chosen: Record<string, string>) => void }) {
  const [chosen, setChosen] = useState(value);
  return (
    <>
      {groups(chosen).map((g) => (
        <div key={g.key} role="group" aria-label={g.label ?? g.key}>
          {g.label ? <div style={{ fontSize: 12, color: F.muted, fontWeight: 600, margin: "2px 0 6px" }}>{g.label}</div> : null}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {g.opts.map((o) => {
              const on = chosen[g.key] === o.k;
              return (
                <button key={o.k} type="button" aria-pressed={on} onClick={() => setChosen({ ...chosen, [g.key]: o.k })}
                  style={{ ...PLAIN, height: 40, padding: "0 14px", borderRadius: 999, fontSize: 13.5, fontWeight: on ? 700 : 600, background: on ? F.grad : F.card, color: on ? "#FFFFFF" : F.ink, boxShadow: on ? "none" : `inset 0 0 0 1px ${F.line}` }}>
                  {o.l}
                </button>
              );
            })}
          </div>
        </div>
      ))}
      <ShowButton onTap={() => onShow(chosen)} />
    </>
  );
}
export function ShowButton({ onTap, l = "Show" }: { onTap: () => void; l?: string }) {
  return (
    <button type="button" onClick={onTap}
      style={{ ...PLAIN, width: "100%", minHeight: 46, marginTop: 6, borderRadius: 12, background: F.grad, color: "#FFFFFF", fontSize: 15, fontWeight: 700, textAlign: "center" }}>{l}</button>
  );
}

// ---- ⋯ ------------------------------------------------------------------------
/** The ⋯ sheet: each line does one thing and closes the sheet; a switched-on line carries a tick. */
export function MoreSheet({ open, onClose, items }: { open: boolean; onClose: () => void; items: MoreItem[] }) {
  const rows: SheetRow[] = items.map((i) => ({ key: i.l, l: i.l, s: i.s, icon: i.on ? Check : i.icon, onTap: () => { onClose(); i.onTap(); } }));
  return <FinSheet open={open} onClose={onClose} title="More" rows={rows} />;
}


// ---- the main figure -------------------------------------------------------------
export type MonthBar = { key: string; l: string; sen: number | null; on: boolean; onTap?: () => void };
/** The card with the one figure the page is about. */
export function ReportHero({ k, sen, sub, bars, children, test }: { k: string; sen: number | null; sub?: ReactNode; bars?: MonthBar[]; children?: ReactNode; test?: string }) {
  const top = Math.max(1, ...(bars ?? []).map((b) => Math.abs(b.sen ?? 0)));
  return (
    <section data-testid={test} style={{ ...CARD, padding: 14 }}>
      <div style={{ fontSize: 12, color: F.muted, fontWeight: 600 }}>{k}</div>
      <div data-main-figure style={{ fontSize: 26, lineHeight: "32px", fontWeight: 800, letterSpacing: "-.01em", color: (sen ?? 0) < 0 ? F.neg : F.ink, ...NUM }}>{rm(sen)}</div>
      {sub ? <div style={{ fontSize: 12, color: F.muted, marginTop: 2, lineHeight: 1.45 }}>{sub}</div> : null}
      {bars?.length ? (
        <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
          {bars.map((b) => (
            <button key={b.key} type="button" disabled={!b.onTap} onClick={b.onTap} aria-label={`${b.l}: ${rm(b.sen)}`} aria-pressed={b.on}
              style={{ ...PLAIN, flex: 1, minWidth: 0, padding: 0, cursor: b.onTap ? "pointer" : "default" }}>
              <span style={{ display: "flex", alignItems: "flex-end", height: 48 }}>
                <span style={{ width: "100%", height: b.sen === null ? 0 : Math.max(2, (Math.abs(b.sen) / top) * 48), borderRadius: "4px 4px 0 0", background: (b.sen ?? 0) < 0 ? F.neg : b.on ? F.gold : F.sand, opacity: (b.sen ?? 0) < 0 && !b.on ? 0.45 : 1 }} />
              </span>
              <span style={{ display: "block", textAlign: "center", fontSize: 11, lineHeight: "18px", color: b.on ? F.ink : F.muted, fontWeight: b.on ? 700 : 500 }}>{b.l}</span>
            </button>
          ))}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/** A difference in words: green up, red down (`goodUp` false turns the colours). */
export function Change({ sen, goodUp = true }: { sen: number; goodUp?: boolean }) {
  const c = sen === 0 ? F.muted : sen > 0 === goodUp ? F.pos : F.neg;
  return <b style={{ color: c, ...NUM }}>{sen > 0 ? "+" : ""}{rm(sen)}</b>;
}

/** One bar in parts with the names under it. */
export function PartsBar({ title, sen, parts, colours, width = 100 }: { title: string; sen: number; parts: { label: string; sen: number }[]; colours: readonly string[]; width?: number }) {
  const pos = parts.reduce((s, p) => s + Math.max(0, p.sen), 0);
  return (
    <div style={{ marginTop: 10 }}>
      <div style={{ fontSize: 12.5, color: F.body, fontWeight: 600, ...NUM }}>{title} · {rm(sen)}</div>
      <div aria-hidden style={{ display: "flex", gap: 2, height: 18, margin: "5px 0 4px", borderRadius: 6, overflow: "hidden", width: `${Math.max(2, Math.min(100, width))}%` }}>
        {pos > 0 ? parts.map((p, i) => (p.sen > 0 ? <span key={p.label} style={{ width: `${(p.sen / pos) * 100}%`, background: colours[i % colours.length] }} /> : null)) : null}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "2px 12px", fontSize: 11.5, color: F.muted }}>
        {parts.map((p, i) => <span key={p.label} style={{ display: "inline-flex", alignItems: "center", gap: 5, ...NUM }}><span style={{ width: 8, height: 8, borderRadius: 2, background: colours[i % colours.length] }} />{p.label} {fig(p.sen)}</span>)}
      </div>
    </div>
  );
}

// ---- lines that open ----------------------------------------------------------------
export type LadderLook = {
  level: number; flipped: ReadonlySet<string>; flip: (id: string) => void;
  /** Opens an account. */
  onCode?: (n: LadderNode) => void;
  /** Small text under a line. */
  sub?: (n: LadderNode, depth: number) => string | undefined;
  /** Colour and sign of a figure; the default is ink, with a loss in red. */
  colour?: (n: LadderNode) => string | undefined;
  signed?: boolean;
  /** Thin bars under the top lines. */
  bars?: boolean; barColour?: (n: LadderNode) => string | undefined;
  /** The figure's text when it is not simply `fig(vals[0])` (debit and credit). */
  text?: (n: LadderNode) => ReactNode;
};
export function Ladder({ nodes, look, test }: { nodes: LadderNode[]; look: LadderLook; test?: string }) {
  const share = look.bars ? shareOfLargest(nodes) : null;
  return (
    <section data-testid={test} style={CARD}>
      {nodes.map((n, i) => <Line key={n.id} n={n} depth={0} first={i === 0} look={look} share={share} />)}
    </section>
  );
}

function Line({ n, depth, first, look, share }: { n: LadderNode; depth: number; first: boolean; look: LadderLook; share: ((n: LadderNode) => number) | null }) {
  const open = isOpen(n, depth, look.level, look.flipped);
  const opens = n.kids.length > 0;
  const tap = opens ? () => look.flip(n.id) : n.code && look.onCode ? () => look.onCode?.(n) : undefined;
  const top = depth === 0;
  const sum = n.kind === "result";
  const v = n.vals[0];
  const sub = look.sub?.(n, depth);
  const est = n.est?.[0];
  const colour = look.colour?.(n) ?? (!n.turned && (v ?? 0) < 0 ? F.neg : F.ink);
  // A cost that lowers the costs (stock carried forward) says so with a plus.
  const text = look.text ? look.text(n) : look.signed || (n.turned && (v ?? 0) > 0) ? figSigned(v) : fig(v);
  return (
    <>
      <button type="button" data-line={n.label} aria-expanded={opens ? open : undefined} disabled={!tap} onClick={tap}
        style={{ ...PLAIN, display: "block", width: "100%", minHeight: 44, padding: `${top ? 9 : 7}px 14px ${top ? 9 : 7}px ${14 + depth * 14}px`, background: sum ? F.cream : "transparent", borderTop: first ? "none" : `1px ${top ? "solid" : "dashed"} ${F.line}`, cursor: tap ? "pointer" : "default" }}>
        <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
          {opens ? <ChevronRight size={14} strokeWidth={2.4} color={F.goldMid} style={{ flex: "none", transform: open ? "rotate(90deg)" : "none", transition: "transform .15s" }} /> : null}
          <span style={{ flex: 1, minWidth: 0, fontSize: top ? 14 : 13, lineHeight: 1.3, fontWeight: sum ? 800 : top ? 700 : opens ? 600 : 500, overflowWrap: "anywhere" }}>
            {n.label}
            {est ? <span style={{ marginLeft: 6, padding: "1px 6px", borderRadius: 999, background: "var(--fin-tone-warn-bg)", color: "var(--fin-tone-warn-fg)", fontSize: 11, fontWeight: 700 }}>Estimate</span> : null}
          </span>
          <span style={{ flex: "none", textAlign: "right", fontSize: top ? 14 : 13, fontWeight: sum ? 800 : top ? 700 : 600, color: colour, whiteSpace: "nowrap", ...NUM }}>{text}</span>
          {n.code && tap ? <ChevronRight size={14} strokeWidth={2} color={F.chev} style={{ flex: "none", marginRight: -4 }} /> : null}
        </span>
        {sub ? <span style={{ display: "block", fontSize: 11.5, color: F.muted, marginTop: 2, ...NUM }}>{sub}</span> : null}
        {top && share && n.kind === "group" ? <span aria-hidden style={{ display: "block", height: 5, marginTop: 6, borderRadius: 3, background: F.track, overflow: "hidden" }}><span style={{ display: "block", height: "100%", width: `${share(n)}%`, background: look.barColour?.(n) ?? F.goldLight }} /></span> : null}
      </button>
      {open ? n.kids.map((k) => <Line key={k.id} n={k} depth={depth + 1} first={false} look={look} share={null} />) : null}
    </>
  );
}

// ---- months side by side ---------------------------------------------------------------
export type TableCol = { key: string; l: string; s?: string; soft?: boolean };
/** The name column stays, the months swipe, RM '000. A tap on a name opens the line; a tap on a figure opens its accounts. */
export function MonthTable({ cols, nodes, look, onFigure, test }: {
  cols: TableCol[]; nodes: LadderNode[]; look: Pick<LadderLook, "level" | "flipped" | "flip">; onFigure?: (n: LadderNode, j: number) => (() => void) | undefined; test?: string;
}) {
  const flat: { n: LadderNode; depth: number }[] = [];
  const walk = (list: LadderNode[], depth: number) => { for (const n of list) { flat.push({ n, depth }); if (isOpen(n, depth, look.level, look.flipped)) walk(n.kids, depth + 1); } };
  walk(nodes, 0);
  const stick: CSSProperties = { position: "sticky", left: 0, zIndex: 1, background: F.card, borderRight: `1px solid ${F.line}`, textAlign: "left", width: 128, minWidth: 128, maxWidth: 128 };
  return (
    <div data-testid={test} style={{ ...CARD, overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
      <table style={{ borderCollapse: "separate", borderSpacing: 0, fontSize: 13, minWidth: "100%", ...NUM }}>
        <thead>
          <tr>
            <th scope="col" style={{ ...stick, padding: "9px 10px", fontSize: 12, fontWeight: 600, color: F.muted }}>RM '000</th>
            {cols.map((c) => <th key={c.key} scope="col" style={{ padding: "9px 11px", textAlign: "right", whiteSpace: "nowrap", fontSize: 12, fontWeight: 600, color: c.soft ? F.teal : F.muted }}>{c.l}{c.s ? <span style={{ display: "block", fontSize: 11 }}>{c.s}</span> : null}</th>)}
          </tr>
        </thead>
        <tbody>
          {flat.map(({ n, depth }) => {
            const strong = n.kind === "result";
            const opens = n.kids.length > 0;
            const bg = strong ? F.cream : F.card;
            const edge = `1px solid ${depth ? F.hair : F.line}`;
            return (
              <tr key={n.id}>
                <th scope="row" style={{ ...stick, background: bg, borderTop: edge, padding: 0 }}>
                  <button type="button" disabled={!opens} aria-expanded={opens ? isOpen(n, depth, look.level, look.flipped) : undefined} onClick={opens ? () => look.flip(n.id) : undefined}
                    style={{ ...PLAIN, display: "flex", alignItems: "center", gap: 4, width: "100%", minHeight: 42, padding: `6px 6px 6px ${10 + depth * 8}px`, fontSize: depth ? 12 : 13, lineHeight: 1.25, fontWeight: strong ? 800 : depth ? 500 : 700, cursor: opens ? "pointer" : "default" }}>
                    {opens ? <ChevronRight size={12} strokeWidth={2.6} color={F.goldMid} style={{ flex: "none", transform: isOpen(n, depth, look.level, look.flipped) ? "rotate(90deg)" : "none" }} /> : null}
                    <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{n.label}</span>
                  </button>
                </th>
                {cols.map((c, j) => {
                  const v = n.vals[j] ?? null;
                  const tap = v === null ? undefined : onFigure?.(n, j);
                  const style: CSSProperties = { ...PLAIN, display: "block", width: "100%", minHeight: 42, padding: "0 11px", textAlign: "right", whiteSpace: "nowrap", fontSize: 13, fontWeight: strong ? 800 : depth ? 500 : 600, color: v !== null && v < 0 && !n.turned ? F.neg : c.soft ? F.teal : F.ink, cursor: tap ? "pointer" : "default", ...NUM };
                  return (
                    <td key={c.key} style={{ borderTop: edge, background: bg, padding: 0 }}>
                      <button type="button" disabled={!tap} onClick={tap} title={rm(v)} aria-label={`${n.label}, ${c.l}${c.s ? ` ${c.s}` : ""}: ${rm(v)}`} style={style}>{thousands(v)}{n.est?.[j] ? <span style={{ color: F.amber }}>*</span> : null}</button>
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function SmallNote({ children }: { children: ReactNode }) {
  return <p style={{ margin: 0, padding: "0 4px", fontSize: 11.5, lineHeight: 1.5, color: F.muted }}>{children}</p>;
}
