// ---------------------------------------------------------------------------
// mcp-bulk.ts — one AI proposal for many records (owner 2026-12-16, AI
// Connector PR E: "bulk changes with preview").
//
//   propose_bulk_change {changes: [{method, path, body}], title?}
//            up to BULK_MAX (200) rows. Each row is built and checked exactly
//            like propose_change (lib/mcp-change.ts buildGenericChange: the
//            catalog, never-delete, fence, list / lines rules), one existing
//            record per row (no creates), no record twice. The whole proposal
//            is ALWAYS high tier: after the person's yes in chat it waits for
//            their own Approve in Hookka. Each row still needs its module's
//            switch for its own tier and the person's permission for its route.
//   preview  the approval card lists every row before -> after (the stored
//            before-read) and can be downloaded as Excel.
//   approve  each row runs on its own through runChange: its own stale check
//            (refused rows are skipped, the rest still run), its own audit row,
//            its own result — written to mcp_bulk_results as soon as that row
//            has run (one row per row), so a run stopped part way still shows
//            which rows are done, and a done row is never run again.
//   limit    a bulk counts as bulkWeight(rows) actions against the daily cap.
// ---------------------------------------------------------------------------
import { memoizeSelfApply } from "./self-apply";
import { buildGenericChange, callTier, matchRoute, runChange, type ChangeDeps, type ChangeOutcome, type ChangePayload, type Tier } from "./mcp-change";

type Db = D1Database;
type Obj = Record<string, unknown>;

export const BULK_MAX = 200;
export const BULK_TOOL = "propose_bulk_change";
export type BulkChangeRowResult = { row: number; record: string; ok: boolean; status: number; text: string };

let _ready: Promise<void> | null = null;
function ensureBulkTables(db: Db): Promise<void> {
  return memoizeSelfApply(() => _ready, (p) => { _ready = p; }, async () => {
    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS mcp_bulk_results (
           id          TEXT NOT NULL,
           row_no      INTEGER NOT NULL,
           user_id     TEXT NOT NULL,
           done_at     TEXT NOT NULL,
           row_json    TEXT NOT NULL,
           PRIMARY KEY (id, row_no)
         )`,
      )
      .run();
  });
}
export function _resetBulkStoreForTests(): void {
  _ready = null;
}

const s = (v: unknown): string => (v === undefined || v === null ? "" : String(v));
const isPlain = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** Rows per counted action: a bulk of n rows counts as ceil(n / 10) against ACTIONS_PER_DAY (review 2026-12-17). */
export const BULK_ROWS_PER_ACTION = 10;
export function bulkWeight(rows: number): number {
  return Math.max(1, Math.ceil(rows / BULK_ROWS_PER_ACTION));
}

/**
 * One row per DOCUMENT, not per path: /sales-orders/so-1 and /sales-orders/so-1/dates
 * are the same record (review 2026-12-17). The keys of a row: its read-back path
 * (the record as the ERP shows it) and its module + record id.
 */
export function bulkDocKeys(doc: { resource?: string; id?: string; readPath?: string }, path: string): string[] {
  const keys = [`doc:${s(doc.resource)}|${s(doc.id) || path}`];
  if (doc.readPath) keys.push(`read:${doc.readPath.replace(/\/+$/, "")}`);
  return keys;
}

/** Build the bulk proposal: every row like propose_change, then one payload (rows = requests[i] + docs[i]). */
export async function buildBulkChange(deps: ChangeDeps, args: Obj): Promise<{ ok: true; payload: ChangePayload; warnings: string[] } | { ok: false; error: string; status: number }> {
  const list = args.changes;
  if (!Array.isArray(list) || !list.length) return { ok: false, status: 400, error: "changes must be a list of {method, path, body} — one per record." };
  if (list.length > BULK_MAX) return { ok: false, status: 400, error: `At most ${BULK_MAX} rows in one bulk change (got ${list.length}). Split it.` };
  const payload: ChangePayload = { name: BULK_TOOL, module: "", tier: "high", requests: [], docs: [], title: "", bulkRows: [], aiBody: true };
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < list.length; i++) {
    const one = list[i];
    if (!isPlain(one)) return { ok: false, status: 400, error: `Row ${i + 1}: must be {method, path, body}.` };
    const b = await buildGenericChange(deps, one);
    if (!b.ok) return { ok: false, status: b.status, error: `Row ${i + 1}: ${b.error}` };
    const p = b.payload;
    const req = p.requests[0];
    const doc = p.docs[0];
    if (p.requests.length !== 1 || p.docs.length !== 1) return { ok: false, status: 400, error: `Row ${i + 1}: one change per row.` };
    if (doc.createdBy) return { ok: false, status: 400, error: `Row ${i + 1}: a bulk change edits existing records only — create records one by one with propose_change.` };
    const keys = bulkDocKeys(doc, req.path);
    if (keys.some((k) => seen.has(k))) return { ok: false, status: 400, error: `Row ${i + 1}: ${doc.number || req.path} is already in this bulk change — one row per record (put all of its fields in one row).` };
    for (const k of keys) seen.add(k);
    payload.requests.push(req);
    payload.docs.push(doc);
    payload.bulkRows!.push({ module: p.module, tier: p.tier, title: p.title });
    for (const w of b.warnings) if (!warnings.includes(w)) warnings.push(w);
  }
  const mods = [...new Set(payload.bulkRows!.map((r) => r.module))];
  payload.module = mods.length === 1 ? mods[0] : "several";
  const given = s(args.title).trim().slice(0, 120);
  payload.title = `Bulk change: ${given || `${list.length} records`} in ${mods.join(", ")} (${list.length} rows).`;
  payload.notes = [`${list.length} records. Each row is checked again when you approve: a row changed since is skipped, the rest still run; each row is logged on its own.`];
  return { ok: true, payload, warnings };
}

/** Row i of a bulk payload as a normal one-record change. */
export function bulkRow(p: ChangePayload, i: number): ChangePayload {
  const r = p.bulkRows![i];
  return { name: p.name, module: r.module, tier: r.tier, requests: [p.requests[i]], docs: [p.docs[i]], title: r.title, aiBody: true };
}

/**
 * The proposal-time checks for a bulk payload (instead of one module check):
 * each row's module switch for its own tier. The tier of a row's call is
 * taken again from the route now (a stored row can never carry a lower one).
 */
export function bulkGateRows(p: ChangePayload): { module: string; tier: Tier }[] {
  const out = new Map<string, { module: string; tier: Tier }>();
  (p.bulkRows ?? []).forEach((r, i) => {
    const hit = matchRoute(p.requests[i].method, p.requests[i].path);
    const tier: Tier = r.tier === "high" || (hit && callTier(hit.route, p.requests[i].body).tier === "high") ? "high" : "normal";
    const k = `${r.module}|${tier}`;
    if (!out.has(k)) out.set(k, { module: r.module, tier });
  });
  return [...out.values()];
}

/**
 * Approve: every row on its own through runChange (switches for its tier, stale
 * re-read, fence, permission, write, audit). `record` is called for each row
 * that ran (Activity › AI changes + Undo per row).
 */
export async function runBulkChange(
  deps: ChangeDeps & { userId: string; now?: () => number },
  cid: string,
  p: ChangePayload,
  record?: (rowCid: string, row: ChangePayload) => Promise<void>,
): Promise<ChangeOutcome & { rows: BulkChangeRowResult[] }> {
  const n = p.bulkRows?.length ?? 0;
  // Rows already run for this approval (a run that stopped part way): kept, never run again.
  const already = new Map((await bulkResultsFor(deps.db, deps.userId, [cid]).catch(() => ({}) as Record<string, BulkChangeRowResult[]>))[cid]?.map((r) => [r.row, r]) ?? []);
  const rows: BulkChangeRowResult[] = [];
  for (let i = 0; i < n; i++) {
    const prev = already.get(i + 1);
    if (prev) {
      rows.push(prev);
      continue;
    }
    const row = bulkRow(p, i);
    const rowCid = `${cid}.r${i + 1}`;
    let o: ChangeOutcome;
    try {
      o = await runChange(deps, rowCid, row);
    } catch (e) {
      o = { ok: false, status: 500, text: `Not done — ${e instanceof Error ? e.message : String(e)}` };
    }
    const record_ = row.docs[0]?.number || row.docs[0]?.id || row.requests[0].path;
    const result: BulkChangeRowResult = { row: i + 1, record: record_, ok: o.ok, status: o.status, text: o.text.split("\n")[0].slice(0, 300) };
    rows.push(result);
    // Kept the moment the row has run, before the next one starts.
    await saveBulkRow(deps.db, cid, deps.userId, result, deps.now?.() ?? Date.now());
    if (o.ok && record) await record(rowCid, row);
  }
  const done = rows.filter((r) => r.ok).length;
  const failed = rows.filter((r) => !r.ok);
  const text =
    `${done === n ? "Done" : done ? "Partly done" : "Not done"}: ${done} of ${n} rows changed.` +
    (failed.length ? `\nNot done: ${failed.slice(0, 20).map((r) => `row ${r.row} ${r.record} (${r.text.replace(/^Not done — /, "")})`).join("; ")}${failed.length > 20 ? ` +${failed.length - 20} more` : ""}.` : "") +
    "\nEach row is logged in the change history under your name, via the AI connector.";
  // Partly done is still a decision that ran: 207 keeps it apart from a clean 200.
  return { ok: done > 0, status: done === n ? 200 : done ? 207 : failed[0]?.status ?? 409, text, rows };
}

async function saveBulkRow(db: Db, id: string, userId: string, row: BulkChangeRowResult, now: number): Promise<void> {
  try {
    await ensureBulkTables(db);
    await db
      .prepare("INSERT INTO mcp_bulk_results (id, row_no, user_id, done_at, row_json) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id, row_no) DO NOTHING")
      .bind(id, row.row, userId, new Date(now).toISOString(), JSON.stringify(row))
      .run();
  } catch (e) {
    console.warn("[mcp-bulk] row result not kept:", e instanceof Error ? e.message : String(e));
  }
}

/** Per-row results of this person's approved bulk changes (the approval card). */
export async function bulkResultsFor(db: Db, userId: string, ids: string[]): Promise<Record<string, BulkChangeRowResult[]>> {
  const want = ids.filter(Boolean);
  if (!want.length) return {};
  await ensureBulkTables(db);
  const res = await db
    .prepare(`SELECT id, row_no, row_json FROM mcp_bulk_results WHERE user_id = ? AND id IN (${want.map(() => "?").join(", ")}) ORDER BY id, row_no`)
    .bind(userId, ...want)
    .all<Obj>();
  const out: Record<string, BulkChangeRowResult[]> = {};
  for (const r of res.results ?? []) {
    try {
      (out[s(r.id)] ??= []).push(JSON.parse(s(r.row_json ?? r.rowJson)) as BulkChangeRowResult);
    } catch {
      /* skip a broken row */
    }
  }
  for (const k of Object.keys(out)) out[k].sort((a, b) => a.row - b.row);
  return out;
}

/** What the AI shows for a bulk proposal: the first rows, and where the full list is. */
export function bulkSummary(p: ChangePayload, lines: string[], warnings: string[] = []): string {
  const n = p.bulkRows?.length ?? 0;
  const shown = lines.slice(0, 30);
  return (
    `HIGH-RISK bulk change — after your yes here it waits for your own Approve in Hookka (Settings → AI Connector), where every row is listed before -> after and can be downloaded as Excel.\n` +
    `${p.title}\n` +
    shown.map((l) => `- ${l}`).join("\n") +
    (lines.length > shown.length ? `\n- … +${lines.length - shown.length} more (${n} rows in all)` : "") +
    (warnings.length ? `\n${warnings.map((w) => `Warning: ${w}`).join("\n")}` : "") +
    `\nEach row runs as you; the ERP checks your permission again, a row changed since is skipped, and each row is logged under your name, via the AI connector.`
  );
}
