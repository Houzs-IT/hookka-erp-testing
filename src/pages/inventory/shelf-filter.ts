// Stock Take: narrow the list to one category (Bedframe, Sofa…) and one part
// (Base, Cushion, Divan…). Only what is in the list is offered.
type Line = { category?: string; wipType?: string };
/** value, text on the button, how many lines it leaves. */
export type ShelfOption = [string, string, number];

const title = (v: string) => (v === v.toUpperCase() ? v.charAt(0) + v.slice(1).toLowerCase() : v);

function options(values: string[]): ShelfOption[] {
  const n = new Map<string, number>();
  for (const v of values) if (v) n.set(v, (n.get(v) ?? 0) + 1);
  return [["", "All", values.length], ...[...n].sort((a, b) => a[0].localeCompare(b[0])).map(([v, c]): ShelfOption => [v, title(v), c])];
}

/** A choice that no line has any more (another department was picked) shows all. */
export function narrowShelf<T extends Line>(lines: T[], category: string, part: string): { shown: T[]; categories: ShelfOption[]; parts: ShelfOption[] } {
  const pick = (from: T[], v: string, of: (l: T) => string | undefined) => (v && from.some((l) => of(l) === v) ? from.filter((l) => of(l) === v) : from);
  const inCategory = pick(lines, category, (l) => l.category);
  return {
    shown: pick(inCategory, part, (l) => l.wipType),
    categories: options(lines.map((l) => l.category ?? "")),
    parts: options(inCategory.map((l) => l.wipType ?? "")),
  };
}

/** The map without these ids: a line whose stock moved must be counted again. */
export function without(map: Record<string, string>, ids: string[]): Record<string, string> {
  const gone = new Set(ids);
  return Object.fromEntries(Object.entries(map).filter(([id]) => !gone.has(id)));
}
/** True when any of the tabs holds a typed count. */
export const anyTyped = (tabs: Record<string, Record<string, string>>): boolean =>
  Object.values(tabs).some((m) => Object.values(m).some((v) => v.trim() !== ""));
