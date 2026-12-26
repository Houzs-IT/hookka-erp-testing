// ---------------------------------------------------------------------------
// mcp-bulk.ts — one AI proposal for many records (owner 2026-12-16, AI
// Connector PR E: "bulk changes with preview").
//
//   propose_bulk_change {changes: [{method, path, body}], title?}
//            up to BULK_MAX (500) rows. Each row is built and checked exactly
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
//            its own result. mcp_bulk_row_results gets a "started" row BEFORE a
//            row runs and its result right after; if either cannot be written
//            the batch stops there. A row that has a started row is never run
//            again (a row started with no result is "uncertain").
//   stopped  no chunking and no resume: the Approve claim is one-shot. A batch
//            with no finish and no row activity for BULK_STALL_MS shows as
//            "interrupted" (ran / uncertain / not run); the person may propose
//            the NOT-RUN rows again as a NEW bulk proposal (reproposeRemaining),
//            which waits for a new Approve. Uncertain rows are never re-run.
//   limit    a bulk counts as bulkWeight(rows) actions against the daily cap.
// ---------------------------------------------------------------------------
import { memoizeSelfApply } from "./self-apply";
import { areaWords, plainText } from "./mcp-words";
import { buildGenericChange, changeLines, companyLine, runChange, type ChangeDeps, type ChangeOutcome, type ChangePayload } from "./mcp-change";
import { checkProposal } from "./mcp-propose-checks";
import { createAwaitingChange, finishPendingAction } from "./mcp-actions";

type Db = D1Database;
type Obj = Record<string, unknown>;

// 500 rows in one change (owner 2026-12-22, was 200): it runs in parts, so a large one finishes.
export const BULK_MAX = 500;
export const BULK_TOOL = "propose_bulk_change";
/** One row of a bulk run. state: ran (has a result), uncertain (started, no result), reproposed (not run; in a new proposal). */
export type BulkRowState = "ran" | "uncertain" | "reproposed";
export type BulkChangeRowResult = { row: number; record: string; ok: boolean; status: number; text: string; state?: BulkRowState; at?: string; total?: number };
/** No finish and no row activity for this long: the run is taken as interrupted (Workers stop a request long before). */
export const BULK_STALL_MS = 5 * 60_000;

let _ready: Promise<void> | null = null;
function ensureBulkTables(db: Db): Promise<void> {
  return memoizeSelfApply(() => _ready, (p) => { _ready = p; }, async () => {
    await db
      .prepare(
        // A NEW name (review 2026-12-17): an earlier canary may have left mcp_bulk_results with another shape.
        `CREATE TABLE IF NOT EXISTS mcp_bulk_row_results (
           id          TEXT NOT NULL,
           row_no      INTEGER NOT NULL,
           user_id     TEXT NOT NULL,
           record      TEXT NOT NULL,
           total       INTEGER NOT NULL,
           started_at  TEXT NOT NULL,
           done_at     TEXT,
           row_json    TEXT,
           PRIMARY KEY (id, row_no)
         )`,
      )
      .run();
  });
}
export function _resetBulkStoreForTests(): void {
  _ready = null;
}

/**
 * One request runs a bulk for about this long, then answers "more" and the page asks for the next part
 * (owner 2026-12-22: 40 rows in one request were cut off part way). Shorter than the browser's 30 s.
 */
export const BULK_SLICE_MS = 18_000;

const s = (v: unknown): string => (v === undefined || v === null ? "" : String(v));
const isPlain = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** Rows per counted action: a bulk of n rows counts as ceil(n / 10) in the day's action count (review 2026-12-17). */
export const BULK_ROWS_PER_ACTION = 10;
export function bulkWeight(rows: number): number {
  return Math.max(1, Math.ceil(rows / BULK_ROWS_PER_ACTION));
}

/**
 * One row per DOCUMENT, not per path: /sales-orders/so-1 and /sales-orders/so-1/dates
 * are the same record (review 2026-12-17). The keys of a row: its read-back path
 * (the record as the ERP shows it) and its module + record id.
 */
export function bulkDocKeys(doc: { resource?: string; id?: string; readPath?: string; part?: string }, path: string): string[] {
  // One job card of a production order: its own record here, so many cards of one order go in one bulk.
  if (doc.part) return [`part:${s(doc.resource)}|${s(doc.id)}|${doc.part}`];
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
  payload.title = `Bulk change: ${given || `${list.length} records`} in ${mods.map(areaWords).join(", ")} (${list.length} rows).`;
  payload.notes = [`${list.length} records. Each row is checked again when you approve: a row changed since is skipped, the rest still run; each row is logged on its own.`];
  return { ok: true, payload, warnings };
}

/** Row i of a bulk payload as a normal one-record change. */
export function bulkRow(p: ChangePayload, i: number): ChangePayload {
  const r = p.bulkRows![i];
  return { name: p.name, module: r.module, tier: r.tier, requests: [p.requests[i]], docs: [p.docs[i]], title: r.title, aiBody: true };
}

export { bulkGateRows } from "./mcp-propose-checks";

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
  /** Stop after this long and answer more: true (the rest runs on the next call). Not set = run to the end. */
  sliceMs?: number,
): Promise<ChangeOutcome & { rows: BulkChangeRowResult[]; more?: boolean }> {
  const n = p.bulkRows?.length ?? 0;
  const iso = () => new Date(deps.now?.() ?? Date.now()).toISOString();
  await ensureBulkTables(deps.db);
  let rows: BulkChangeRowResult[] = [];
  let stop = "";
  let skipped = 0;
  const clock = () => deps.now?.() ?? Date.now();
  const t0 = clock();
  // Rows of an earlier part: known up front, so a late part does not ask the database about each of them again.
  const seen = new Set(((await bulkResultsFor(deps.db, deps.userId, [cid]))[cid] ?? []).map((r) => r.row));
  for (let i = 0; i < n; i++) {
    if (sliceMs !== undefined && rows.length > 0 && clock() - t0 >= sliceMs) return partDone(deps, cid, n, rows);
    if (i > 0 && seen.has(i + 1)) {
      skipped++;
      continue;
    }
    const row = bulkRow(p, i);
    const rowCid = `${cid}.r${i + 1}`;
    const rec = row.docs[0]?.number || row.docs[0]?.id || row.requests[0].path;
    // Closed meanwhile (its remaining rows were proposed again): nothing more runs here.
    if (!(await batchOpen(deps.db, cid))) {
      stop = `Stopped before row ${i + 1}: this change was closed while it ran (its remaining rows were proposed again).`;
      break;
    }
    // "Started" BEFORE the write: a row with this mark is never run again. Cannot write it → stop.
    let started: boolean;
    try {
      started = await startBulkRow(deps.db, cid, deps.userId, i + 1, n, rec, iso());
    } catch (e) {
      stop = `Stopped before row ${i + 1}: it could not be marked as started (${e instanceof Error ? e.message : String(e)}). Rows ${i + 1}–${n} did not run.`;
      break;
    }
    if (!started) {
      skipped++; // already started or proposed again: never twice
      continue;
    }
    let o: ChangeOutcome;
    try {
      o = await runChange(deps, rowCid, row);
    } catch (e) {
      o = { ok: false, status: 500, text: `Not done — ${e instanceof Error ? e.message : String(e)}` };
    }
    const result: BulkChangeRowResult = { row: i + 1, record: rec, ok: o.ok, status: o.status, text: o.text.split("\n")[0].slice(0, 300), state: "ran" };
    rows.push(result);
    // Kept the moment the row has run. Cannot write it → stop: nothing more runs without a record.
    try {
      await finishBulkRow(deps.db, cid, result, iso());
    } catch (e) {
      stop = `Stopped after row ${i + 1}: its result could not be saved (${e instanceof Error ? e.message : String(e)}) — it ${o.ok ? "did run" : "was not done"}; check it in the ERP. Rows after it did not run.`;
      break;
    }
    if (o.ok && record) await record(rowCid, row);
  }
  if (skipped && !stop) {
    // Rows of an earlier part count too. One that started moments ago may still be running in another request: not the end yet.
    const all = (await bulkResultsFor(deps.db, deps.userId, [cid]))[cid] ?? [];
    if (all.some((r) => r.state === "uncertain" && clock() - Date.parse(r.at ?? "") < BULK_STALL_MS)) return partDone(deps, cid, n, rows);
    rows = all;
  }
  const done = rows.filter((r) => r.ok).length;
  const failed = rows.filter((r) => !r.ok);
  const text =
    (stop ? `${stop}\n` : "") +
    `${done === n ? "Done" : done ? "Partly done" : "Not done"}: ${done} of ${n} rows changed.` +
    (failed.length ? `\nNot done: ${failed.slice(0, 20).map((r) => `row ${r.row} ${r.record} (${r.text.replace(/^Not done — /, "")})`).join("; ")}${failed.length > 20 ? ` +${failed.length - 20} more` : ""}.` : "") +
    "\nEach row is logged in the change history under your name, via the AI connector.";
  if (stop) return { ok: false, status: 500, text, rows };
  // Partly done is still a decision that ran: 207 keeps it apart from a clean 200.
  return { ok: done > 0, status: done === n ? 200 : done ? 207 : failed[0]?.status ?? 409, text, rows };
}

/** A part has run and rows are left: the change stays open (no finish), the page asks for the next part. */
async function partDone(deps: ChangeDeps & { userId: string }, cid: string, n: number, rows: BulkChangeRowResult[]): Promise<ChangeOutcome & { rows: BulkChangeRowResult[]; more: boolean }> {
  const all = (await bulkResultsFor(deps.db, deps.userId, [cid]))[cid] ?? [];
  return { ok: true, status: 202, more: true, rows, text: `${all.filter((r) => r.state !== "uncertain").length} of ${n} rows have run so far.` };
}

async function batchOpen(db: Db, id: string): Promise<boolean> {
  const r = await db.prepare("SELECT result_status FROM mcp_pending_actions WHERE id = ?").bind(id).first<Obj>();
  return !!r && (r.result_status ?? r.resultStatus ?? null) === null;
}

/** Insert the "started" mark; false if the row already has one (started before, or proposed again). Throws on a DB error. */
async function startBulkRow(db: Db, id: string, userId: string, rowNo: number, total: number, record: string, at: string): Promise<boolean> {
  const r = await db
    .prepare("INSERT INTO mcp_bulk_row_results (id, row_no, user_id, record, total, started_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id, row_no) DO NOTHING RETURNING row_no")
    .bind(id, rowNo, userId, record.slice(0, 200), total, at)
    .first<Obj>();
  return !!r;
}

async function finishBulkRow(db: Db, id: string, row: BulkChangeRowResult, at: string): Promise<void> {
  await db.prepare("UPDATE mcp_bulk_row_results SET done_at = ?, row_json = ? WHERE id = ? AND row_no = ?").bind(at, JSON.stringify(row), id, row.row).run();
}

/** Per-row results of this person's bulk changes (the approval card): ran, uncertain (started, no result) and proposed again. */
export async function bulkResultsFor(db: Db, userId: string, ids: string[]): Promise<Record<string, BulkChangeRowResult[]>> {
  const want = ids.filter(Boolean);
  if (!want.length) return {};
  await ensureBulkTables(db);
  const res = await db
    .prepare(`SELECT id, row_no, record, total, started_at, done_at, row_json FROM mcp_bulk_row_results WHERE user_id = ? AND id IN (${want.map(() => "?").join(", ")}) ORDER BY id, row_no`)
    .bind(userId, ...want)
    .all<Obj>();
  const out: Record<string, BulkChangeRowResult[]> = {};
  for (const r of res.results ?? []) {
    const rowNo = Number(r.row_no ?? r.rowNo);
    const at = s(r.done_at ?? r.doneAt) || s(r.started_at ?? r.startedAt);
    const json = s(r.row_json ?? r.rowJson);
    const total = Number(r.total) || undefined;
    let one: BulkChangeRowResult;
    try {
      one = json ? { state: "ran", ...(JSON.parse(json) as BulkChangeRowResult), at, total } : { row: rowNo, record: s(r.record), ok: false, status: 0, text: "Started, but no result was saved: check this record in the ERP.", state: "uncertain", at, total };
    } catch {
      continue;
    }
    (out[s(r.id)] ??= []).push(one);
  }
  for (const k of Object.keys(out)) out[k].sort((a, b) => a.row - b.row);
  return out;
}

/** Which rows ran, which are uncertain, which did not run (row numbers, 1-based). */
export function bulkProgress(n: number, rows: BulkChangeRowResult[]): { ran: number[]; uncertain: number[]; notRun: number[]; reproposed: number[] } {
  const by = new Map(rows.map((r) => [r.row, r.state ?? "ran"]));
  const out = { ran: [] as number[], uncertain: [] as number[], notRun: [] as number[], reproposed: [] as number[] };
  for (let i = 1; i <= n; i++) {
    const st = by.get(i);
    (st === "ran" ? out.ran : st === "uncertain" ? out.uncertain : st === "reproposed" ? out.reproposed : out.notRun).push(i);
  }
  return out;
}

/** An approved bulk with no finish: still running, or interrupted (no activity for BULK_STALL_MS). */
export function bulkRunState(usedAt: string, rows: BulkChangeRowResult[], now: number): "running" | "interrupted" {
  const last = Math.max(Date.parse(usedAt) || 0, ...rows.map((r) => Date.parse(r.at ?? "") || 0));
  return now - last > BULK_STALL_MS ? "interrupted" : "running";
}

/** A closed interrupted bulk (its not-run rows were proposed again): finishPendingAction status. */
export const BULK_CLOSED_STATUS = 0;

/**
 * "Propose the remaining rows again" (review 2026-12-17): only the owner, only an
 * interrupted bulk. Builds a NEW bulk proposal from the rows that did NOT run —
 * built and checked again as the person (fresh before-read), waiting for a new
 * Approve in Hookka. Uncertain rows are never included. Each not-run row is
 * claimed first (a "started" mark: it can never also run in the old batch, even
 * if that run is still alive), then the old one is closed (a live run stops).
 */
export async function reproposeRemaining(
  deps: ChangeDeps & { userId: string; now?: () => number },
  id: string,
): Promise<{ ok: true; id: string; rows: number[]; text: string } | { ok: false; status: number; text: string }> {
  const now = deps.now?.() ?? Date.now();
  await ensureBulkTables(deps.db);
  const a = await deps.db.prepare("SELECT user_id, payload_json, used_at, result_status FROM mcp_pending_actions WHERE id = ?").bind(id).first<Obj>();
  if (!a || s(a.user_id ?? a.userId) !== deps.userId) return { ok: false, status: 404, text: "Unknown approval." };
  let p: ChangePayload;
  try {
    p = JSON.parse(s(a.payload_json ?? a.payloadJson) || "{}") as ChangePayload;
  } catch {
    return { ok: false, status: 409, text: "This change can no longer be read." };
  }
  const usedAt = s(a.used_at ?? a.usedAt);
  if (!p.bulkRows?.length || !usedAt || (a.result_status ?? a.resultStatus ?? null) !== null) return { ok: false, status: 409, text: "Only a bulk change that stopped part way can have its remaining rows proposed again." };
  const done = (await bulkResultsFor(deps.db, deps.userId, [id]))[id] ?? [];
  if (bulkRunState(usedAt, done, now) !== "interrupted") return { ok: false, status: 409, text: "It may still be running. Try again in a few minutes." };
  const prog = bulkProgress(p.bulkRows.length, done);
  if (!prog.notRun.length) return { ok: false, status: 409, text: "No row is left that did not run." };
  const changes = (rowsNo: number[]) => rowsNo.map((r) => ({ method: p.requests[r - 1].method, path: p.requests[r - 1].path, body: p.requests[r - 1].body }));
  const title = `remaining ${prog.notRun.length} rows of an interrupted bulk change`;
  // Built and checked as the person now, before anything is closed.
  const built = await buildBulkChange(deps, { title, changes: changes(prog.notRun) });
  if (!built.ok) return { ok: false, status: built.status, text: `Cannot propose them again: ${built.error}` };
  // The same pre-checks as propose_bulk_change: main switch, never, fence, company account, permission, switches, before-read.
  const pre = await checkProposal(deps, built.payload, BULK_TOOL);
  if (!pre.ok) return { ok: false, status: pre.status, text: `Cannot propose them again: ${pre.text}` };
  // Claim each not-run row (the old batch can then never run it), then close the old one.
  const iso = new Date(now).toISOString();
  const claimed: number[] = [];
  for (const r of prog.notRun) {
    const rec = p.docs[r - 1]?.number || p.docs[r - 1]?.id || p.requests[r - 1].path;
    const mark: BulkChangeRowResult = { row: r, record: rec, ok: false, status: 0, text: "Not run here: proposed again.", state: "reproposed" };
    const got = await deps.db
      .prepare("INSERT INTO mcp_bulk_row_results (id, row_no, user_id, record, total, started_at, done_at, row_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id, row_no) DO NOTHING RETURNING row_no")
      .bind(id, r, deps.userId, rec.slice(0, 200), p.bulkRows.length, iso, iso, JSON.stringify(mark))
      .first<Obj>();
    if (got) claimed.push(r);
  }
  if (!claimed.length) return { ok: false, status: 409, text: "No row is left that did not run." };
  const payload = claimed.length === prog.notRun.length ? built.payload : (await rebuild(deps, changes(claimed), title)) ?? null;
  if (!payload) {
    await finishPendingAction(deps.db, id, BULK_CLOSED_STATUS, `Interrupted: rows ${prog.ran.join(", ") || "none"} ran; the rest could not be proposed again.`);
    return { ok: false, status: 409, text: "Cannot propose them again now. Ask the AI to prepare them again." };
  }
  const summary = bulkSummary(payload, changeLines(payload));
  const made = await createAwaitingChange(deps.db, { userId: deps.userId, payload, summary, weight: bulkWeight(claimed.length) }, now);
  await finishPendingAction(
    deps.db,
    id,
    BULK_CLOSED_STATUS,
    `Interrupted: ${prog.ran.length} rows ran, ${prog.uncertain.length} uncertain (not run again); ${claimed.length} rows proposed again (${made.id}).`,
  );
  return { ok: true, id: made.id, rows: claimed, text: `${claimed.length} rows that did not run are proposed again. They wait for your Approve.` };
}

async function rebuild(deps: ChangeDeps, changes: Obj[], title: string): Promise<ChangePayload | null> {
  const b = await buildBulkChange(deps, { title, changes });
  if (!b.ok) return null;
  return (await checkProposal(deps, b.payload, BULK_TOOL)).ok ? b.payload : null;
}

/** What the AI shows for a bulk proposal: the first rows, and where the full list is. */
export function bulkSummary(p: ChangePayload, lines: string[], warnings: string[] = []): string {
  const n = p.bulkRows?.length ?? 0;
  const shown = lines.slice(0, 30);
  return (
    `${p.title}\n${companyLine(p)}\n` +
    shown.map((l) => `- ${l}`).join("\n") +
    (lines.length > shown.length ? `\n- … +${lines.length - shown.length} more (${n} rows in all)` : "") +
    (warnings.length ? `\n${warnings.map((w) => `Warning: ${plainText(w)}`).join("\n")}` : "") +
    "\nEach row is checked again when it is saved: one that somebody changed since is skipped." +
    "\nNothing is saved yet. This is a high-risk change: say yes here, then open Settings → AI Connector → Approvals in Hookka and click Approve. Every row is listed there before -> after and can be downloaded as Excel."
  );
}
