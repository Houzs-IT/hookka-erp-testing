// Merge seat-height entries over a base list, keyed by (height, tier). Legacy
// entries without a tier are PRICE_2. Entries in `base` that the patch does not
// mention (including heights no longer in Maintenance → Sizes) are kept
// untouched, so a merge can change or add a cell but never drop one. Shared by
// the customer price route and the master product price route (both take
// `seatHeightPricesMode: "merge"`), which is what lets the AI connector edit
// seat-height prices without a way to lose a line.
export function mergeSeatHeightPrices(
  base: { height: string; priceSen: number; tier?: string }[],
  patch: { height: string; priceSen: number; tier?: string }[],
): { height: string; priceSen: number; tier?: string }[] {
  const norm = (h: unknown) => String(h ?? "").replace(/"/g, "").trim();
  const key = (e: { height: string; tier?: string }) => `${norm(e.height)}|${e.tier ?? "PRICE_2"}`;
  const out = base.map((e) => ({ ...e }));
  for (const p of patch) {
    const i = out.findIndex((e) => key(e) === key(p));
    if (i >= 0) out[i] = { ...p };
    else out.push({ ...p });
  }
  return out;
}
