// HK-0036 — Print Schedule "Group by colour" + Layout / Metres columns on the
// Fab Cut tab. One block = one nesting job = one new .plt [YH, 2026-11-30]:
// BEDFRAME (and ACCESSORY) by colour, SOFA by model + colour, due date
// ascending inside a block. Pure, so the print and the Excel share it.

export type CutRowLike = {
  jobCardId: string;
  category: string;
  model: string;
  productCode: string;
  size: string;
  colour: string;
  dueDate: string;
  soId: string;
};
export type CutLayout = { productCode: string; sizeLabel: string; name: string; metres: number | null };
export type CutMarkerLike = { id: string; fileName: string; metres: number | null; jobCardIds: string[] };

const CAT_ORDER = ["BEDFRAME", "SOFA", "ACCESSORY"];
const catIdx = (c: string) => {
  const i = CAT_ORDER.indexOf(c);
  return i < 0 ? CAT_ORDER.length : i; // unknown categories last
};
// Same loose size match as CncTemplatePanel: `2 S`, `2S`, `2s` are one size.
const normSize = (s: string) => String(s ?? "").replace(/["\s]/g, "").toLowerCase();

export function cutGroupLabel(r: CutRowLike): string {
  const cat = (r.category || "OTHER").toUpperCase();
  const colour = r.colour || "(no colour)";
  return cat === "SOFA" ? `SOFA · ${r.model} · ${colour}` : `${cat} · ${colour}`;
}

export function groupForCutting<T extends CutRowLike>(rows: T[]): { label: string; rows: T[] }[] {
  const byLabel = new Map<string, { label: string; cat: string; rows: T[] }>();
  for (const r of rows) {
    const label = cutGroupLabel(r);
    let g = byLabel.get(label);
    if (!g) byLabel.set(label, (g = { label, cat: (r.category || "").toUpperCase(), rows: [] }));
    g.rows.push(r);
  }
  const groups = [...byLabel.values()].sort(
    (a, b) => catIdx(a.cat) - catIdx(b.cat) || a.label.localeCompare(b.label),
  );
  for (const g of groups) {
    g.rows.sort(
      (a, b) => (a.dueDate || "9999").localeCompare(b.dueDate || "9999") || a.soId.localeCompare(b.soId),
    );
  }
  return groups.map(({ label, rows: rs }) => ({ label, rows: rs }));
}

/** Layout for one row: sofa → library .plt (metres as written); else → attached .plt (metres on the block). */
export function layoutFor(
  r: CutRowLike,
  layouts: CutLayout[],
  markers: CutMarkerLike[],
): { name: string; metres: number | null } | null {
  if ((r.category || "").toUpperCase() === "SOFA") {
    const t = layouts.find((l) => l.productCode === r.productCode && normSize(l.sizeLabel) === normSize(r.size));
    return t ? { name: t.name, metres: t.metres } : null;
  }
  const names = markers.filter((m) => m.jobCardIds.includes(r.jobCardId)).map((m) => m.fileName);
  return names.length ? { name: names.join(", "), metres: null } : null;
}

/** The .plt files attached to a block's cards, and their metres total (null when none known). */
export function groupMarkers(rows: CutRowLike[], markers: CutMarkerLike[]): { names: string[]; metres: number | null } {
  const ids = new Set(rows.map((r) => r.jobCardId));
  const hit = markers.filter((m) => m.jobCardIds.some((id) => ids.has(id)));
  const known = hit.filter((m) => m.metres != null);
  return {
    names: hit.map((m) => m.fileName),
    metres: known.length ? known.reduce((s, m) => s + (m.metres ?? 0), 0) : null,
  };
}
