// ---------------------------------------------------------------------------
// keep-lines.ts — owner 2026-12-15: the AI connector never deletes anything,
// and dropping a line from a list is a delete. Used by the connector's write
// fence (mcp-change.ts childDropError: a PO's items, a product's BOM, a
// supplier's materials …) and by routes/kv-config.ts for an AI write to a
// settings object (the merged result may never lose a field or an entry).
//
// A list may gain entries and have entries edited, never lose one:
//   rows with an id   matched by the id key the EXISTING rows use (id, lineId,
//                     itemId, key) — a sent row without that key is a new row,
//                     so an alias ({lineId: "B"} for {id: "B"}) never stands in
//   rows without one  matched as a multiset on their key field (code,
//                     productCode, materialCode, itemCode, sku, name) — two "X"
//                     lines stay two; an option list is known by its option
//                     name (value) while no two are the same; rows with no key
//                     field at all cannot be told apart, so a change to that
//                     list is refused
//   plain values      a multiset: every value there now stays (["m1","m2"])
//   nested lists      checked inside each matched row (items[].sub[]), by id
//                     or, for rows matched by code, pairwise in order
// Pure; tests/mcp-write-coverage.test.mjs.
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;

const isPlain = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
// Ids and codes are compared with String() on both sides, the way the handlers compare them
// (grn.ts String(ex.id) === String(r.id), purchase-orders.ts String(it.id)), so 7 and "7" are the
// same line. Never trimmed: a sent key with spaces around it is refused (spacedKeyError).
const str = (v: unknown): string => (v === undefined || v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));

/** A sent id / code / plain entry with spaces around it: the handler would store it as a new line and drop the real one. */
function spacedKeyError(at: string, sent: unknown[], keys: string[]): string | null {
  for (const x of sent) {
    const vals = isPlain(x) ? keys.map((k) => [k, x[k]] as const) : [["entry", x] as const];
    for (const [k, v] of vals) if (typeof v === "string" && v !== v.trim()) return `"${at}" has ${k} "${v}" with spaces around it — the ERP would store it as a new line and drop the real one. Send it exactly as it is now.`;
  }
  return null;
}

const ID_KEYS = ["id", "lineId", "itemId", "key"];
const CODE_KEYS = ["code", "productCode", "materialCode", "itemCode", "sku", "name", "invoiceId", "deptCode"];

/** An option list ({value: "Front Drawer", priceSen}): the name tells the options apart only while it is text and no two are the same. */
const optionNames = (rows: Obj[]): boolean => rows.every((r) => typeof r.value === "string" && r.value !== "") && new Set(rows.map((r) => r.value)).size === rows.length;

/** The same value whatever the order of its keys. */
const canon = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canon).join(",")}]` : isPlain(v) ? `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}` : JSON.stringify(v ?? null);

const hasArray = (v: unknown, depth = 0): boolean => depth < 12 && (Array.isArray(v) || (isPlain(v) && Object.values(v).some((x) => hasArray(x, depth + 1))));

const list = (ids: string[]) => `${ids.slice(0, 5).join(", ")}${ids.length > 5 ? ` and ${ids.length - 5} more` : ""}`;

function counts(xs: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  return m;
}

/** Entries of `have` (as a multiset) that `next` no longer holds. */
function missing(have: string[], next: string[]): string[] {
  const n = counts(next);
  const out: string[] = [];
  for (const [v, c] of counts(have)) if ((n.get(v) ?? 0) < c) out.push(v);
  return out;
}

export type KeepOpts = {
  /** A settings object written whole: every field there now must still be there (at every level). */
  keepKeys?: boolean;
};

/**
 * null = `next` keeps every line / entry `current` has (at every level).
 * Otherwise what would be dropped, for the person.
 */
export function linesDropError(current: unknown, next: unknown, where = "", opts: KeepOpts = {}, depth = 0): string | null {
  if (depth > 12) return null;
  const at = where || "the list";
  if (Array.isArray(current)) {
    if (!current.length) return null;
    if (!Array.isArray(next)) return `"${at}" would replace a list of ${current.length} with something else — dropping a line is a delete.`;
    if (!current.some(isPlain) && !next.some(isPlain)) {
      const spaced = spacedKeyError(at, next, []);
      if (spaced) return spaced;
      const gone = missing(current.map(str), next.map(str));
      return gone.length ? `"${at}" would drop ${list(gone)} — dropping an entry is a delete, and the AI connector never deletes. Send every entry there now.` : null;
    }
    const rows = current.filter(isPlain);
    const sent = next.filter(isPlain);
    if (rows.length !== current.length) return `"${at}" mixes lines and plain values, so the AI cannot check that none is dropped — change it in the ERP.`;
    const idKey = ID_KEYS.find((k) => rows.some((r) => str(r[k])));
    const spacedId = idKey ? spacedKeyError(at, sent, [idKey]) : null;
    if (spacedId) return spacedId;
    const withId = idKey ? rows.filter((r) => str(r[idKey])) : [];
    const noId = idKey ? rows.filter((r) => !str(r[idKey])) : rows;
    if (idKey) {
      const byId = new Map<string, Obj>();
      for (const r of sent) if (str(r[idKey])) byId.set(str(r[idKey]), r);
      const gone = withId.map((r) => str(r[idKey])).filter((id) => !byId.has(id));
      if (gone.length) return `"${at}" would drop ${list(gone)} — dropping a line is a delete, and the AI connector never deletes. Send every line there now (edited or not), each with its ${idKey}.`;
      for (const r of withId) {
        const s = byId.get(str(r[idKey])) as Obj;
        const here = `${at}[${idKey}=${str(r[idKey])}]`;
        // A line sent without its own sub-lines would lose them.
        const lost = Object.keys(r).find((k) => Array.isArray(r[k]) && (r[k] as unknown[]).length > 0 && !(k in s));
        if (lost) return `"${here}.${lost}" is left out — send that line's ${lost} too (dropping a line is a delete).`;
        const e = linesDropError(r, s, here, opts, depth + 1);
        if (e) return e;
      }
    }
    if (noId.length) {
      const codeKey = CODE_KEYS.find((k) => noId.every((r) => str(r[k]))) ?? (optionNames(noId) ? "value" : undefined);
      const spacedCode = codeKey ? spacedKeyError(at, sent, [codeKey]) : null;
      if (spacedCode) return spacedCode;
      // Nothing to tell them apart: fine only when every one of them is sent exactly as it is now (a BOM's code segments).
      if (!codeKey && !missing(noId.map(canon), sent.map(canon)).length) return null;
      if (!codeKey) return `"${at}" has ${noId.length} line(s) with nothing to tell them apart (no id or code), so the AI cannot check that none is dropped — change it in the ERP.`;
      const newRows = idKey ? sent.filter((r) => !str(r[idKey])) : sent;
      const gone = missing(
        noId.map((r) => str(r[codeKey])),
        newRows.map((r) => str(r[codeKey])),
      );
      if (gone.length) return `"${at}" would drop a line with ${codeKey} ${list(gone)} — dropping a line is a delete, and the AI connector never deletes.`;
      // Each line keeps its own sub-lists too: pair the rows that share a code, in order, and check inside each pair.
      const pool = new Map<string, Obj[]>();
      for (const r of newRows) {
        const c = str(r[codeKey]);
        pool.set(c, [...(pool.get(c) ?? []), r]);
      }
      for (const r of noId) {
        const c = str(r[codeKey]);
        const s = (pool.get(c) ?? []).shift() as Obj;
        const here = `${at}[${codeKey}=${c}]`;
        const lost = Object.keys(r).find((k) => Array.isArray(r[k]) && (r[k] as unknown[]).length > 0 && !(k in s));
        if (lost) return `"${here}.${lost}" is left out — send that line's ${lost} too (dropping a line is a delete).`;
        const e = linesDropError(r, s, here, opts, depth + 1);
        if (e) return e;
      }
    }
    return null;
  }
  if (isPlain(current)) {
    if (!isPlain(next)) return opts.keepKeys || hasArray(current) ? `"${at}" would replace ${opts.keepKeys ? "a group of settings" : "lines"} with something else.` : null;
    if (opts.keepKeys) {
      const gone = Object.keys(current).filter((k) => !(k in next));
      if (gone.length) return `"${where ? `${where}.` : ""}${gone[0]}" would be taken out${gone.length > 1 ? ` (and ${gone.length - 1} more)` : ""} — removing a setting is a delete, and the AI connector never deletes.`;
    }
    for (const [k, v] of Object.entries(next)) {
      const sub = where ? `${where}.${k}` : k;
      if (!(k in current)) {
        if (!opts.keepKeys && hasArray(v)) return `"${sub}" holds lines the AI cannot read back, so it cannot check that none is dropped — change it in the ERP.`;
        continue;
      }
      const e = linesDropError(current[k], v, sub, opts, depth + 1);
      if (e) return e;
    }
  }
  return null;
}

/** Deep merge for an AI write to a settings object: objects merge field by field; anything else is replaced. */
export function deepMerge(stored: unknown, patch: unknown, depth = 0): unknown {
  if (depth > 20 || !isPlain(stored) || !isPlain(patch)) return patch;
  const out: Obj = { ...stored };
  for (const [k, v] of Object.entries(patch)) out[k] = k in stored ? deepMerge(stored[k], v, depth + 1) : v;
  return out;
}

export { hasArray };
