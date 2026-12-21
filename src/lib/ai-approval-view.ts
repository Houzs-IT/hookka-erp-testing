// Compact view helpers for the AI approvals list (owner 2026-12-19: "如果几百个
// ... 排版整合 整顿一下 show 一些重要的就可以了 然后不要重复show"). A row shows
// one line: title and the first before -> after; everything else
// (who asked, all changes, notes, exactly what runs) opens on a click.
// The list shows PAGE rows at a time and can be narrowed to one module.

/** Rows shown before "Show more". */
export const PAGE = 50;

/** Raw stored field names, as a person reads them. Unknown camelCase is split and a trailing "Sen" (money in sen) dropped. */
const FIELD_WORDS: Record<string, string> = { basePriceSen: "unit price", price1Sen: "price" };
export function niceField(label: string): string {
  return label.replace(/\b[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+\b/g, (w) => FIELD_WORDS[w] ?? w.replace(/Sen$/, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase());
}

/** The document part of a before -> after line, left out when the title already names it. */
export function pairDoc(doc: string, title: string): string {
  return doc && title.includes(doc) ? "" : doc;
}

/** Old proposals repeat a line's unit price in a note that the before -> after already shows: drop that part. */
export function trimNote(note: string, hasPairs: boolean): string {
  if (!hasPairs) return note;
  return note.replace(/^(Line \d+): unit price RM [\d.,]+ -> RM [\d.,]+, (line total -> RM [\d.,]+)$/, "$1 $2");
}

/** One row of notes joined with " · ". */
export function noteLine(notes: readonly string[], hasPairs: boolean): string {
  return notes.map((n) => trimNote(n, hasPairs)).join(" · ");
}

/** Modules among the rows with how many each, most first (a filter appears only when there are 2+). */
export function moduleCounts(rows: readonly { module: string }[]): { module: string; n: number }[] {
  const m = new Map<string, number>();
  for (const r of rows) m.set(r.module, (m.get(r.module) ?? 0) + 1);
  return [...m].map(([module, n]) => ({ module, n })).sort((a, b) => b.n - a.n || a.module.localeCompare(b.module));
}

/** What the server puts for "before" when there is none to read: a new record. */
export const NO_BEFORE = "(not shown to you)";
/** There is an old value to strike through. */
export const hasBefore = (before: string): boolean => before !== NO_BEFORE;

const ID_LIKE = /^[a-z]{2,6}-[0-9a-f-]{1,}$/i;
/**
 * The one before -> after shown on the collapsed line: money, a date, a quantity or a status says more than an
 * internal id, so those come first; otherwise the first value that is not an id.
 */
export function headlinePair<T extends { field: string; after: string }>(pairs: readonly T[]): T | undefined {
  return (
    pairs.find((p) => /price|amount|sen$|date|qty|quantity|status/i.test(p.field) && !ID_LIKE.test(p.after)) ??
    pairs.find((p) => !ID_LIKE.test(p.after)) ??
    pairs[0]
  );
}
