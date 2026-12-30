// Sentences for a screen that has nothing to show: say why, never print a number that was not measured.

/** The BOM page's product list: no products at all is not the same as no match. */
export function bomListEmptyText(o: { total: number; failed: boolean; search: string; pendingOnly: boolean; category: string }): string {
  if (o.total === 0) return o.failed ? "Couldn't load the products." : "No products yet.";
  if (o.search.trim()) return "No products match your search";
  if (o.pendingOnly) return "No products here are waiting for a BOM.";
  return o.category === "ALL" ? "No products to show." : "No products in this category.";
}

export const NO_CAPACITY = "no capacity recorded";

/** A figure worked out against a day's capacity: a dash when none is recorded (not 176000%, not 0%). */
export const againstCapacity = (value: string, capacity: number): string => (capacity > 0 ? value : "—");
