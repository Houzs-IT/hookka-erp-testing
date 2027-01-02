// Compact view helpers for the AI approvals list (owner 2026-12-19: "如果几百个
// ... 排版整合 整顿一下 show 一些重要的就可以了 然后不要重复show"). A row shows
// one line: title and the first before -> after; everything else
// (who asked, all changes, notes, exactly what runs) opens on a click.
// The list shows PAGE rows at a time and can be narrowed to one module.

/** Rows shown before "Show more". */
export const PAGE = 50;

/** Raw stored field names, as a person reads them. Unknown camelCase is split and a trailing "Sen" (money in sen) dropped. */
const FIELD_WORDS: Record<string, string> = {
  basePriceSen: "unit price",
  price1Sen: "price 1",
  effectiveFrom: "starts from",
  seatHeightPrices: "seat-height prices",
  seatHeightPricesMode: "how the prices are saved",
  pricesByHeight: "prices by seat height",
  wipComponents: "WIP parts",
  l1Processes: "processes",
  l1Materials: "materials",
  distributedAt: "sent to production",
  pic1Id: "PIC 1",
  pic2Id: "PIC 2",
  customerDeliveryDate: "customer delivery date",
  hookkaExpectedDD: "Hookka delivery date",
};
export function niceField(label: string): string {
  return label.replace(/\b[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+\b/g, (w) => FIELD_WORDS[w] ?? w.replace(/Sen$/, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase());
}

/** "customer delivery date" → "Customer delivery date". */
export const sentenceCase = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** Stored days inside a text read as 2 Jan 2027. A date that is part of a code (PO-2027-01-02) stays as it is. */
export const plainDates = (text: string): string =>
  // No look-behind: iOS 15 has none (tests/phone-old-ios).
  text.replace(/(^|[^\w-])(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?![\w-])/g, (_, lead: string, y: string, m: string, d: string) => `${lead}${Number(d)} ${MONTHS[Number(m) - 1]} ${y}`);
/** The Malaysian day of an ISO instant, as 2 Jan 2027. */
export function dayOf(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? "" : plainDates(new Date(t + 8 * 3_600_000).toISOString().slice(0, 10));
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
  // A decided row whose details are gone may have no module: it counts under All only, not as a second "All".
  for (const r of rows) if (r.module) m.set(r.module, (m.get(r.module) ?? 0) + 1);
  return [...m].map(([module, n]) => ({ module, n })).sort((a, b) => b.n - a.n || a.module.localeCompare(b.module));
}

const rm = (sen: number) => `RM ${(sen / 100).toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/**
 * A stored value as a person reads it (owner 2026-12-22: "乱码？"): seat-height prices as 24" RM 1,050.00, any
 * other list as how many entries. `short` = the collapsed line: the first two prices and how many more.
 */
export function niceValue(v: string, short = false, field = ""): string {
  const t = v.trim();
  // A price per seat height stored as {"24": 210000, ...} in sen (sofa combos): only for a price field.
  if (/price/i.test(field) && /^\{"\d{2,3}":\d+/.test(t)) {
    const cells = [...t.matchAll(/"(\d{2,3})":(\d+)/g)].map((m) => `${m[1]}" ${rm(Number(m[2]))}`);
    const more = /\+(\d+) more$/.exec(t);
    const list = short && cells.length > 2 ? `${cells.slice(0, 2).join(", ")} +${cells.length - 2}` : cells.join(", ");
    return /…|\.\.\./.test(t) && !short ? `${list}, …` : list + (more && !short ? ` +${more[1]} more` : "");
  }
  if (!t.startsWith("[") && !t.startsWith("{")) return v;
  const cells = [...t.matchAll(/\{[^{}]*\}/g)].flatMap((m) => {
    const h = /"height":"([^"]*)"/.exec(m[0]);
    const p = /"priceSen":(\d+)/.exec(m[0]);
    const tier = /"tier":"PRICE_(\d+)"/.exec(m[0]);
    return h && p ? [{ text: `${h[1]}" ${rm(Number(p[1]))}`, tier: tier?.[1] ?? "" }] : [];
  });
  if (cells.length) {
    const tiers = [...new Set(cells.map((c) => c.tier))];
    const one = tiers.length === 1 && tiers[0] ? ` (price ${tiers[0]})` : "";
    const list = cells.map((c) => c.text + (one || !c.tier ? "" : ` (price ${c.tier})`));
    return (short && list.length > 2 ? `${list.slice(0, 2).join(", ")} +${list.length - 2}` : list.join(", ")) + one;
  }
  if (!short) return v;
  try {
    const j: unknown = JSON.parse(t);
    if (Array.isArray(j)) return `${j.length} ${j.length === 1 ? "entry" : "entries"}`;
  } catch {
    /* cut short: shown as it is, shortened */
  }
  return t.length > 60 ? `${t.slice(0, 57)}…` : t;
}

/** Fields that only tell the ERP how to save (merge the prices): nothing a person decides on. */
export const shownPairs = <T extends { field: string }>(pairs: readonly T[]): T[] => pairs.filter((p) => p.field !== "seatHeightPricesMode" && p.field !== "How the prices are saved");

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

type DecidedState = "waiting" | "approved" | "failed" | "rejected" | "expired" | "running" | "interrupted";
const DONE: Record<DecidedState, { text: string; cls: string }> = {
  waiting: { text: "", cls: "" },
  approved: { text: "✓ Approved — done", cls: "text-[#15803D]" },
  failed: { text: "Approved, but not saved", cls: "text-[#B42318]" },
  rejected: { text: "Rejected — nothing changed", cls: "text-[#55534E]" },
  expired: { text: "Expired — nothing changed", cls: "text-[#55534E]" },
  running: { text: "Approved — running", cls: "text-[#8A6A1F]" },
  interrupted: { text: "Stopped part way", cls: "text-[#B42318]" },
};
/** A bulk whose rows did not all go through says how many are done, never just "done". */
export function doneLabel(r: { state: DecidedState; bulkRows?: number; rowResults?: { ok: boolean }[]; doneSince?: boolean }): { text: string; cls: string } {
  if (r.state === "failed" && r.doneSince) return { text: "Not saved then — completed since", cls: "text-[#15803D]" };
  const n = r.bulkRows ?? 0;
  const ok = (r.rowResults ?? []).filter((x) => x.ok).length;
  if (n > 0 && r.rowResults && ok < n && (r.state === "approved" || r.state === "running" || r.state === "interrupted")) {
    if (r.state === "approved") return { text: `${ok} of ${n} rows done`, cls: "text-[#8A6A1F]" };
    return { ...DONE[r.state], text: `${DONE[r.state].text} — ${ok} of ${n}` };
  }
  return DONE[r.state];
}

/** "5 min ago" / "3 h ago". */
export function ago(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
}
