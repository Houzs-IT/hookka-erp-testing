// ---------------------------------------------------------------------------
// audit-diff.ts — the pure half of the audit trail (owner 2026-12-13): changed
// fields only, old -> new, and the before/after rows of a watched write turned
// into one journal entry per document. No DB, no Hono; entity-audit.ts and
// audit.ts both use it.
// ---------------------------------------------------------------------------
type Obj = Record<string, unknown>;

/** One row a watch follows: `key` matches it before/after, `group` is the document it is logged under. */
export type Tracked = {
  key: string;
  group: string;
  /** Field prefix for a child row ("FAB_CUT", "2026-12-01"); null = the document's own fields. */
  label: string | null;
  fields: Obj;
  /** Fields a newly created labelled row shows; otherwise it shows "added". */
  createFields?: readonly string[];
};

export type Watch = {
  resource: string;
  load: () => Promise<Tracked[]>;
};

export type WatchPlan = {
  watches: Watch[];
  /** Action word for an update; "create" / "delete" are derived when the document itself appears / goes. */
  action?: string;
  source?: "ui" | "scan" | "api" | "system";
  /** Actor for a route with no session and no worker token (e.g. "Driver QR link (no login)"). */
  publicActor?: string;
};

export type Change = {
  resource: string;
  resourceId: string;
  action: string;
  before: Obj;
  after: Obj;
};

const NOISE = new Set([
  "updatedat", "createdat", "syncedat", "lastsyncedat", "lastmodifiedat", "version", "revision", "etag",
  "orgid", "id",
]);
const MAX_TEXT = 1000;

const normKey = (k: string) => k.toLowerCase().replace(/_/g, "");

/** A value as stored in the journal: photos and long blobs become a marker, never the bytes. */
export function auditValue(v: unknown): unknown {
  if (v === undefined) return null;
  if (typeof v === "string") {
    if (v.startsWith("data:")) return "[photo]";
    if (v.length > MAX_TEXT) return `[${v.length} characters]`;
    return v;
  }
  if (v && typeof v === "object") {
    const s = JSON.stringify(v);
    return s.length > MAX_TEXT ? `[${s.length} characters]` : v;
  }
  return v;
}

/** Missing, null and "" are one value: nothing to nothing is not a change (owner 2026-12-25). */
export const sameValue = (a: unknown, b: unknown) => JSON.stringify(a === "" ? null : (a ?? null)) === JSON.stringify(b === "" ? null : (b ?? null));

/** Changed fields only: { before: {field: old}, after: {field: new} }. Noise columns are skipped. */
export function changedFields(before: Obj, after: Obj, extraIgnore: readonly string[] = []): { before: Obj; after: Obj } {
  const ignore = new Set([...NOISE, ...extraIgnore.map(normKey)]);
  const b: Obj = {};
  const a: Obj = {};
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (ignore.has(normKey(k))) continue;
    if (sameValue(before[k], after[k])) continue;
    const was = auditValue(before[k]);
    const now = auditValue(after[k]);
    b[k] = was;
    // Both shortened to the same marker: say that it changed, or the reader sees "from X to X".
    a[k] = typeof now === "string" && JSON.stringify(was) === JSON.stringify(now) ? `${now} (changed)` : now;
  }
  return { before: b, after: a };
}

/** The non-empty fields of a new or removed document, for its create / delete entry. */
function compact(row: Obj): Obj {
  const out: Obj = {};
  for (const [k, v] of Object.entries(row)) {
    if (NOISE.has(normKey(k))) continue;
    if (v === null || v === undefined || v === "") continue;
    out[k] = auditValue(v);
  }
  return out;
}

/** Before vs after for one watch, as one Change per document (group). Pure. */
export function diffTracked(resource: string, beforeRows: Tracked[], afterRows: Tracked[], action = "update"): Change[] {
  const byKey = (rows: Tracked[]) => new Map(rows.map((r) => [`${r.group}\u0000${r.key}`, r]));
  const b = byKey(beforeRows);
  const a = byKey(afterRows);
  const groups = new Map<string, { before: Obj; after: Obj; created: boolean; deleted: boolean }>();
  const slot = (g: string) => {
    let s = groups.get(g);
    if (!s) groups.set(g, (s = { before: {}, after: {}, created: false, deleted: false }));
    return s;
  };
  for (const k of new Set([...b.keys(), ...a.keys()])) {
    const was = b.get(k);
    const now = a.get(k);
    const row = (now ?? was) as Tracked;
    const s = slot(row.group);
    const prefix = row.label ? `${row.label}.` : "";
    if (was && now) {
      const d = changedFields(was.fields, now.fields);
      for (const f of Object.keys(d.after)) {
        s.before[prefix + f] = d.before[f];
        s.after[prefix + f] = d.after[f];
      }
    } else if (now) {
      if (!row.label) {
        s.created = true;
        Object.assign(s.after, compact(now.fields));
      } else if (row.createFields?.length) {
        for (const f of row.createFields) {
          if (now.fields[f] === undefined || now.fields[f] === null) continue;
          s.before[prefix + f] = null;
          s.after[prefix + f] = auditValue(now.fields[f]);
        }
      } else {
        s.before[row.label] = null;
        s.after[row.label] = "added";
      }
    } else if (was) {
      if (!row.label) {
        s.deleted = true;
        Object.assign(s.before, compact(was.fields));
      } else {
        s.before[row.label] = "present";
        s.after[row.label] = "removed";
      }
    }
  }
  const out: Change[] = [];
  for (const [group, s] of groups) {
    if (!s.created && !s.deleted && Object.keys(s.after).length === 0 && Object.keys(s.before).length === 0) continue;
    out.push({
      resource,
      resourceId: group,
      action: s.created ? "create" : s.deleted ? "delete" : action,
      before: s.before,
      after: s.after,
    });
  }
  return out;
}
