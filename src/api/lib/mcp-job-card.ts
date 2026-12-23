// ---------------------------------------------------------------------------
// mcp-job-card.ts — propose_job_card_complete (owner 2026-12-17): office staff
// backfill ONE job card's completion date and PIC through the AI connector, as
// the production department page does by hand (src/pages/production/index.tsx
// renderCompletionCell + the PIC 1 dropdown): PATCH /api/production-orders/:id
// {jobCardId, completedDate, status: "COMPLETED", pic1Id}, handled by
// applyPoUpdate in routes/production-orders/_helpers.ts as the signed-in staff
// member with production-orders:update. Never the worker scan route.
//
// Only the named card is sent; the route writes that card alone (plus what the
// ERP does on a completion: WIP stock, labour cost, raw-material issue, the
// order's progress), and records job_card_events under the person. A card that
// is not yet completed turns COMPLETED, which runs those effects, so the
// proposal is high and lists them in plain words (lib/mcp-job-card-plain.ts); a card already completed only gets its date
// and PIC (normal). The card is read again just before the write: any change to
// its status, date or PIC since the proposal refuses it.
// ---------------------------------------------------------------------------
import { docOf, type ChangeDeps, type ChangePayload, type DocWatch } from "./mcp-change";
import { lastStageNote, plainJobCard, soReadyNote } from "./mcp-job-card-plain";
import { filterJcsForCompletionGate } from "./wip-expected";

type Obj = Record<string, unknown>;
type Built = { ok: true; payload: ChangePayload; warnings: string[] } | { ok: false; error: string; status: number };

const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? (v as unknown[]).map(obj) : []);
const s = (v: unknown): string => (v === undefined || v === null ? "" : String(v));
const norm = (v: unknown): string => s(v).trim().replace(/\s+/g, " ").toLowerCase();
const bad = (error: string, status = 400): Built => ({ ok: false, error, status });
const SAFE_ID = /^[A-Za-z0-9._-]{1,80}$/;
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const myToday = (now: number) => new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
const DONE = new Set(["COMPLETED", "TRANSFERRED"]);

/** The production order whose number (or id) is exactly this, as the person can read it; 0 or several = refused. */
async function findOrder(deps: ChangeDeps, raw: string): Promise<{ ok: true; po: Obj; id: string } | { ok: false; error: string; status: number }> {
  const q = raw.trim();
  if (!q || q.length > 80) return { ok: false, error: "Give the production order number.", status: 400 };
  const same = (po: Obj) => norm(po.poNo) === norm(q) || s(po.id) === q;
  if (SAFE_ID.test(q)) {
    const r = await deps.read(`/api/production-orders/${q}`);
    if (r.status === 403) return { ok: false, error: "You don't have access to production orders.", status: 403 };
    if (r.status === 200 && same(docOf(r.body))) return { ok: true, po: docOf(r.body), id: s(docOf(r.body).id) || q };
  }
  const sr = await deps.read("/api/search", { q, limit: 8 });
  if (sr.status === 403) return { ok: false, error: "You don't have access to production orders.", status: 403 };
  const items = arr(obj(obj(sr.body).data).groups)
    .filter((g) => s(g.kind) === "production_order")
    .flatMap((g) => arr(g.items));
  const exact = items.filter((it) => norm(it.label) === norm(q) || s(it.id) === q);
  const ids = [...new Set(exact.map((it) => s(it.id)).filter((id) => SAFE_ID.test(id)))];
  if (ids.length > 1) return { ok: false, error: `"${q}" matches ${ids.length} production orders — give the exact number of one.`, status: 409 };
  if (!ids.length) return { ok: false, error: `No production order is numbered "${q}" — give its exact number.`, status: 404 };
  const r = await deps.read(`/api/production-orders/${ids[0]}`);
  if (r.status !== 200) return { ok: false, error: r.status === 403 ? "You don't have access to production orders." : `${q} could not be read (HTTP ${r.status}).`, status: r.status };
  const po = docOf(r.body);
  if (!same(po)) return { ok: false, error: `No production order is numbered "${q}" — give its exact number.`, status: 404 };
  return { ok: true, po, id: s(po.id) || ids[0] };
}

/** The one worker this PIC names: id, employee number or full name (exact), else a single partial name match. */
export function pickWorker(workers: Obj[], raw: string): { ok: true; w: Obj } | { ok: false; error: string } {
  const q = norm(raw);
  if (!q) return { ok: false, error: "Give the PIC (a worker's name, employee number or id)." };
  const byId = workers.filter((w) => s(w.id) === raw.trim() || norm(w.empNo) === q);
  if (byId.length === 1) return { ok: true, w: byId[0] };
  const exact = workers.filter((w) => norm(w.name) === q);
  const pool = exact.length ? exact : workers.filter((w) => norm(w.name).includes(q));
  if (pool.length === 1) return { ok: true, w: pool[0] };
  if (pool.length > 1) return { ok: false, error: `"${raw.trim()}" matches ${pool.length} workers (${pool.slice(0, 6).map((w) => `${s(w.name)} ${s(w.empNo)}`.trim()).join("; ")}) — give the employee number.` };
  return { ok: false, error: `No worker matches "${raw.trim()}".` };
}

/** propose_job_card_complete: one card's completion date and PIC, through the production page's own route. */
export async function buildJobCardComplete(deps: ChangeDeps, args: Obj): Promise<Built> {
  const stageRaw = s(args.stage ?? args.department).trim();
  if (!stageRaw) return bad("Give the stage (department), e.g. Webbing.");
  const date = s(args.completed_date ?? args.completedDate).trim().slice(0, 10);
  if (!YMD.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) return bad("Give completed_date as YYYY-MM-DD.");
  if (date > myToday(Date.now())) return bad("A completion date cannot be in the future.");

  const f = await findOrder(deps, s(args.production_order ?? args.number));
  if (!f.ok) return f;
  const po = f.po;
  const poNo = s(po.poNo) || f.id;
  if (["CANCELLED", "ON_HOLD"].includes(s(po.status))) return bad(`${poNo} is ${s(po.status)} — its job cards cannot be changed.`, 409);

  const stage = norm(stageRaw);
  const cards = arr(po.jobCards);
  const ofStage = cards.filter((j) => norm(j.departmentCode) === stage || norm(j.departmentName) === stage || norm(j.departmentCode).replace(/_/g, " ") === stage);
  const named = norm(args.job_card);
  const pick = ofStage.length > 1 && named ? ofStage.filter((j) => norm(j.id) === named || norm(j.wipLabel) === named) : ofStage;
  const stages = [...new Set(cards.map((j) => s(j.departmentName) || s(j.departmentCode)).filter(Boolean))];
  if (!pick.length) return bad(`${poNo} has no "${stageRaw}" job card. Its stages: ${stages.join(", ") || "none"}.`, 404);
  if (pick.length > 1) return bad(`${poNo} has ${pick.length} "${stageRaw}" job cards (${pick.map((j) => s(j.wipLabel) || s(j.id)).join("; ")}) — give job_card.`, 409);
  const jc = pick[0];
  const jcId = s(jc.id);
  if (!SAFE_ID.test(jcId)) return bad(`${poNo} ${stageRaw}: the job card has no id the ERP can address.`, 409);
  const stageName = s(jc.departmentName) || s(jc.departmentCode) || stageRaw;

  const wr = await deps.read("/api/workers");
  if (wr.status === 403) return bad("You don't have access to workers, so the PIC cannot be checked.", 403);
  if (wr.status !== 200) return bad(`Workers could not be read (HTTP ${wr.status}), so the PIC cannot be checked.`, wr.status);
  const workers = Array.isArray(obj(wr.body).data) ? arr(obj(wr.body).data) : arr(wr.body);
  const w = pickWorker(workers, s(args.pic));
  if (!w.ok) return bad(w.error, 400);
  const picId = s(w.w.id);
  if (!SAFE_ID.test(picId)) return bad("That worker has no id the ERP can address.", 409);
  const picName = s(w.w.name);

  const wasDone = DONE.has(s(jc.status));
  if (wasDone && s(jc.completedDate).slice(0, 10) === date && s(jc.pic1Id) === picId) return bad(`${poNo} ${stageName} is already completed on ${date} by ${picName} — nothing to change.`, 409);

  const at = `jobCards[id=${jcId}]`;
  const doc: DocWatch = {
    resource: "production-orders",
    id: f.id,
    number: poNo,
    readPath: `/api/production-orders/${f.id}`,
    fields: [
      { label: `${stageName} status`, get: `${at}.status`, intended: wasDone ? s(jc.status) : "COMPLETED", before: undefined, ...(wasDone ? { watch: true } : {}) },
      { label: `${stageName} completion date`, get: `${at}.completedDate`, intended: date, before: undefined },
      { label: `${stageName} PIC`, get: `${at}.pic1Name`, intended: picName, before: undefined },
      { label: `${stageName} PIC id`, get: `${at}.pic1Id`, intended: picId, before: undefined },
    ],
  };
  const body: Obj = { jobCardId: jcId, completedDate: date, pic1Id: picId };
  if (!wasDone) body.status = "COMPLETED";
  // The last open card: the ERP completes the order (recomputePoStatusAndProgress, with its own gate —
  // an HB-only bedframe's DIVAN cards do not count); the sales order turns ready to ship only when every
  // other production order of it is already COMPLETED (cascadePoCompletionToSO). Checked now, said in the summary.
  const gate = filterJcsForCompletionGate({ itemCategory: s(po.itemCategory) || null, specialOrder: s(po.specialOrder) || null }, cards);
  const last = !wasDone && gate.some((j) => s(j.id) === jcId) && gate.every((j) => s(j.id) === jcId || DONE.has(s(j.status)));
  const notes: string[] = [];
  if (last) {
    notes.push(lastStageNote(poNo));
    const soId = s(po.salesOrderId);
    if (SAFE_ID.test(soId)) {
      const so = await deps.read(`/api/sales-orders/${soId}`);
      const sib = so.status === 200 && Array.isArray(obj(so.body).linkedPOs) ? arr(obj(so.body).linkedPOs) : null;
      // Not readable = not said (never guessed).
      if (sib && sib.length && sib.every((x) => s(x.id) === f.id || s(x.status) === "COMPLETED")) notes.push(soReadyNote(s(docOf(so.body).companySOId) || s(po.companySOId) || "of this order"));
    }
  }
  const payload: ChangePayload = {
    name: "propose_job_card_complete",
    module: "production-orders",
    tier: wasDone ? "normal" : "high",
    requests: [{ method: "PATCH", path: `/api/production-orders/${f.id}`, body, extraKeys: Object.keys(body) }],
    docs: [doc],
    title: "",
    ...(notes.length ? { notes } : {}),
  };
  // One plain sentence (lib/mcp-job-card-plain.ts): no ids, no field names, no status codes.
  payload.title = plainJobCard(payload)?.sentence ?? `${poNo} ${stageName}: completed ${date}, by ${picName}.`;
  // The effects are in the summary itself (plain words), not a separate warning.
  return { ok: true, payload, warnings: [] };
}
