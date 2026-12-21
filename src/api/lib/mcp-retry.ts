// ---------------------------------------------------------------------------
// mcp-retry.ts — "Retry" on an AI change that expired or failed (owner
// 2026-12-22: "expire的要有retry ... fail的expire的要能resubmit retry").
//
// A retry never writes anything. It reads the records again as the person,
// runs the same pre-checks as propose_change, and makes a NEW change that waits
// for a new Approve. The old one can be retried once (its body is taken).
//   - a bulk change: only the rows that failed or did not run. Rows that ran
//     are done; a row that started without a result may have run → never again.
//   - a whole list (order lines, access rights) is not sent again when that
//     list changed in the ERP meanwhile: the old list would undo that change.
// ---------------------------------------------------------------------------
import { approvalOutcomeKept, createAwaitingChange } from "./mcp-actions";
import { BULK_TOOL, buildBulkChange, bulkProgress, bulkResultsFor, bulkSummary, bulkWeight } from "./mcp-bulk";
import { hasArray } from "./keep-lines";
import { changeLines, changeSummary, matchRoute, same, type ChangeDeps, type ChangePayload, type DocWatch } from "./mcp-change";
import { checkProposal } from "./mcp-propose-checks";

type Obj = Record<string, unknown>;
type RetryDeps = ChangeDeps & { userId: string; now?: () => number };
type Refused = { ok: false; status: number; text: string };
export type RetryOutcome = { ok: true; id: string; text: string } | Refused;

const s = (v: unknown): string => (v === undefined || v === null ? "" : String(v));
const refuse = (text: string, status = 409): Refused => ({ ok: false, status, text });
const GONE = "The details of this change are no longer kept (they are kept 7 days, and only since 22 Dec 2026). Ask the AI to prepare it again.";

/** A multi-step change that stopped after some of its steps ran: running it again would repeat those steps. */
export const STOPPED_MID_STEPS = /^Stopped at step/;

/** Offer Retry? The same rule the server applies again when it is pressed. */
export function canRetry(state: string, resultStatus: number | null, note: string, p: Partial<ChangePayload>): boolean {
  if (!p.requests?.length || p.undoOf) return false;
  if (state === "expired") return true;
  return (state === "failed" || (state === "approved" && resultStatus === 207)) && !STOPPED_MID_STEPS.test(note);
}

/** A list that would be sent whole, and that is not what it was when the change was prepared. Lists the ERP merges are safe. */
function staleList(before: DocWatch, now: DocWatch, method: string, path: string): boolean {
  const route = matchRoute(method, path)?.route;
  const merged = new Set([...Object.keys(route?.mergeLists ?? {}), ...Object.keys(route?.upsertLists ?? {})]);
  return now.fields.some((f, i) => !!f.get && !f.watch && hasArray(f.intended) && !merged.has(f.label) && !same(f.before, before.fields[i]?.before));
}

export async function retryChange(deps: RetryDeps, id: string): Promise<RetryOutcome> {
  const now = deps.now?.() ?? Date.now();
  const row = await deps.db
    .prepare("SELECT user_id, kind, payload_json, awaiting_since, expires_at, used_at, cancelled_at, result_status, result_note FROM mcp_pending_actions WHERE id = ?")
    .bind(id)
    .first<Obj>();
  if (!row || s(row.user_id ?? row.userId) !== deps.userId || s(row.kind) !== "change" || !s(row.awaiting_since ?? row.awaitingSince)) return refuse("Unknown approval.", 404);
  if (s(row.cancelled_at ?? row.cancelledAt)) return refuse("This change was rejected. Ask the AI to prepare it again if you want it after all.");
  const used = s(row.used_at ?? row.usedAt);
  const rs = row.result_status ?? row.resultStatus ?? null;
  const status = rs === null ? null : Number(rs);
  if (!used && Date.parse(s(row.expires_at ?? row.expiresAt)) > now) return refuse("This change still waits for your Approve.");
  if (used && status === null) return refuse("This change has no result yet: it may still be running. If it stopped part way, press Continue.");
  if (status !== null && !approvalOutcomeKept(status)) return refuse("This change is done. There is nothing to retry.");
  let old: ChangePayload;
  try {
    old = JSON.parse(s(row.payload_json ?? row.payloadJson) || "{}") as ChangePayload;
  } catch {
    return refuse(GONE);
  }
  if (!old.requests?.length) return refuse(GONE);
  if (old.undoOf) return refuse("This was an Undo: press Undo again in Activity.");
  if (STOPPED_MID_STEPS.test(s(row.result_note ?? row.resultNote))) return refuse("Some steps of this change already ran, so it cannot be sent again as it was. Check the record and ask the AI to prepare the rest.");

  const made = old.bulkRows?.length ? await rebuiltBulk(deps, id, old) : await rebuiltOne(deps, old, status);
  if (!made.ok) return made;
  const p = made.payload;

  // Taken once: two presses, or two open tabs, never make two changes.
  const got = await deps.db
    .prepare("UPDATE mcp_pending_actions SET payload_json = '{}' WHERE id = ? AND user_id = ? AND payload_json <> '{}' RETURNING id")
    .bind(id, deps.userId)
    .first<Obj>();
  if (!got) return refuse("This change was already sent again: look under Waiting.");
  const rows = p.bulkRows?.length ?? 0;
  const summary = rows ? bulkSummary(p, changeLines(p)) : changeSummary(p);
  const fresh = await createAwaitingChange(deps.db, { userId: deps.userId, payload: p, summary, weight: rows ? bulkWeight(rows) : 1 }, now);
  const what = rows ? `${rows} rows are ready again.` : "It is ready again.";
  return { ok: true, id: fresh.id, text: `${what} Look under Waiting and press Approve.${made.left ? ` ${made.left}` : ""}` };
}

type Rebuilt = { ok: true; payload: ChangePayload; left?: string } | Refused;

async function rebuiltBulk(deps: RetryDeps, id: string, old: ChangePayload): Promise<Rebuilt> {
  const n = old.bulkRows!.length;
  const res = (await bulkResultsFor(deps.db, deps.userId, [id]))[id] ?? [];
  const failed = res.filter((r) => (r.state ?? "ran") === "ran" && !r.ok).map((r) => r.row);
  const want = [...failed, ...bulkProgress(n, res).notRun].sort((a, b) => a - b);
  if (!want.length) return refuse("No row is left to retry.");
  const build = async (rowNos: number[]) => {
    const title = `${rowNos.length} rows, sent again`;
    return buildBulkChange(deps, { title, changes: rowNos.map((r) => ({ method: old.requests[r - 1].method, path: old.requests[r - 1].path, body: old.requests[r - 1].body })) });
  };
  const b = await build(want);
  if (!b.ok) return refuse(`Cannot send it again: ${b.error}`, b.status);
  const pre = await checkProposal(deps, b.payload, BULK_TOOL);
  if (!pre.ok) return refuse(`Cannot send it again: ${pre.text}`, pre.status);
  const keep = want.filter((r, i) => !staleList(old.docs[r - 1], b.payload.docs[i], old.requests[r - 1].method, old.requests[r - 1].path));
  if (keep.length === want.length) return { ok: true, payload: b.payload };
  if (!keep.length) return refuse("The lists in these records changed in the ERP since. Ask the AI to prepare it again from what they hold now.");
  const b2 = await build(keep);
  if (!b2.ok) return refuse(`Cannot send it again: ${b2.error}`, b2.status);
  const pre2 = await checkProposal(deps, b2.payload, BULK_TOOL);
  if (!pre2.ok) return refuse(`Cannot send it again: ${pre2.text}`, pre2.status);
  return { ok: true, payload: b2.payload, left: `${want.length - keep.length} rows are left out: their lists changed in the ERP since.` };
}

async function rebuiltOne(deps: RetryDeps, old: ChangePayload, status: number | null): Promise<Rebuilt> {
  const p = structuredClone(old);
  const pre = await checkProposal(deps, p, p.name);
  if (!pre.ok) return refuse(`Cannot send it again: ${pre.text}`, pre.status);
  const q = p.requests[0];
  if (p.docs.some((d, i) => staleList(old.docs[i], d, q.method, q.path))) return refuse("The list in this record changed in the ERP since. Ask the AI to prepare it again from what it holds now.");
  // A named tool works its request out from the record (which lines, which dates): only a plain propose_change may go again on a moved record.
  const moved = p.docs.some((d, i) => d.fields.some((f, k) => !!f.get && !same(f.before, old.docs[i]?.fields[k]?.before)));
  if (moved && p.name !== "propose_change") return refuse("The record changed in the ERP since. Ask the AI to prepare it again from what it holds now.");
  if (status !== null && status >= 500) p.notes = [...(p.notes ?? []), "The first try got no clear answer and may have gone through: check the record before you approve."];
  return { ok: true, payload: p };
}
