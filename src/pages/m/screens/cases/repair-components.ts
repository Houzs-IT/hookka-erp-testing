// Canonical damaged-part options come from GET /api/sales-orders/repair-components (the BOM → WIP breakdown).
export type RepairComponentOption = { key: string; label: string; type?: string; qty: number };
export type ComponentPick = { key: string; label: string; qty: number };

/** Variant fields that identify the exact BOM (feed the same query as desktop). */
export type ProductVariant = {
  productCode: string;
  sizeLabel?: string | null;
  sizeCode?: string | null;
  fabricCode?: string | null;
  gapInches?: number | null;
  divanHeightInches?: number | null;
  legHeightInches?: number | null;
};

export function repairComponentsUrl(v: ProductVariant): string | null {
  if (!v.productCode) return null;
  const p = new URLSearchParams({ productCode: v.productCode });
  if (v.sizeLabel) p.set("sizeLabel", v.sizeLabel);
  if (v.sizeCode) p.set("sizeCode", v.sizeCode);
  if (v.fabricCode) p.set("fabricCode", v.fabricCode);
  if (v.gapInches != null) p.set("gapInches", String(v.gapInches));
  if (v.divanHeightInches != null) p.set("divanHeightInches", String(v.divanHeightInches));
  if (v.legHeightInches != null) p.set("legHeightInches", String(v.legHeightInches));
  return `/api/sales-orders/repair-components?${p.toString()}`;
}


/** Placeholder / key-shaped fragments that must never reach the screen (`::` separators, `{MODEL}` templates). */
const RAW_FRAGMENT = /::|\{[A-Z_]+\}/;

/**
 * Human name of a damaged part. Desktop prints `label` only; the BOM key
 * (`5540-2A(RHF)::1::SOFA_CUSHION::{MODEL} -Back Cushion {SEAT_SIZE}`) is an
 * internal id and its unresolved template must never be shown. When the label is
 * missing or itself contains raw fragments, fall back to the readable tail of the
 * key with the `{PLACEHOLDER}` tokens stripped.
 */
export function componentName(c: { key?: string | null; label?: string | null }): string {
  const clean = (v: string) => v.replace(/\{[A-Z_]+\}/g, "").replace(/\s{2,}/g, " ").trim();
  const label = (c.label ?? "").trim();
  if (label && !RAW_FRAGMENT.test(label)) return label;
  const base = label || (c.key ?? "").trim();
  const tail = base.includes("::") ? base.slice(base.lastIndexOf("::") + 2) : base;
  return clean(tail) || clean(base) || "Component";
}

/**
 * Display text for one picked part, desktop-style: `label ×max` is the BOM piece count and the
 * picked qty is the editable number. Mobile shows the picked qty always (even 1) and, when the
 * BOM max is known and larger, "of max" — so a pick of 1 from a ×2 part is distinguishable.
 */
export function pickQtyText(qty: number, max?: number | null): string {
  const q = Math.max(1, Math.floor(qty) || 1);
  const m = max != null ? Math.max(1, Math.floor(max) || 1) : null;
  return m != null && m > 1 ? `×${q} of ${m}` : `×${q}`;
}
