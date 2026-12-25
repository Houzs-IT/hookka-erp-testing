// ---------------------------------------------------------------------------
// mcp-undo.ts — Undo an AI change by reversal (owner 2026-12-16, AI Connector
// redesign PR B; Claude Design Main.dc.html Activity › AI changes).
//
//   record   after every AI change that ran (confirm_action or the in-app
//            Approve), one row in mcp_ai_changes: who, when, what, and — when
//            the change can be put back — the reverse plan: the same route,
//            each field's value BEFORE the change (the stored before-read) and
//            AFTER it (read back right after the change ran).
//   undo     Activity › AI changes › Undo, within 7 days, by the person who
//            made the change or a Super Admin (their normal session; an AI
//            token is refused by the route). The record is read NOW as the
//            person: if any field is no longer what the AI set, it is refused
//            (stale). Otherwise a reverse change is prepared and waits for the
//            person's own Approve, like every high-risk change (approveInApp →
//            runChange: switches, stale re-read, fence, permission, audit).
//   never    nothing is deleted: the original change and its audit row stay;
//            the reverse is a new change with its own audit row. A change that
//            created a record, ran several steps, changed lines or a list, or
//            has no read-back cannot be put back automatically — the row says
//            so and it is done in the ERP.
//
// Table (runtime self-apply, snake_case — migrations do not auto-apply):
//   mcp_ai_changes  id = the change's confirmation id. plan_json holds only the
//                   changed fields' before / after values (what the audit row
//                   already holds), never a request body beyond those keys.
// ---------------------------------------------------------------------------
import { fieldWords, permissionWords } from "./mcp-words";
import { memoizeSelfApply } from "./self-apply";
import { createAwaitingChange, kindAllowed } from "./mcp-actions";
import {
  callTier,
  changeRequestAllowed,
  changeSummary,
  hasObjArray,
  matchRoute,
  missingRoutePermission,
  moduleAllowed,
  readFields,
  same,
  show,
  type ChangeDeps,
  type ChangePayload,
  type DocWatch,
  type Tier,
} from "./mcp-change";

type Db = D1Database;
type Obj = Record<string, unknown>;

export const UNDO_WINDOW_MS = 7 * 86_400_000;

/** What it takes to put a change back: one field edit of one record that can be read again. */
export type UndoPlan = {
  method: string;
  path: string;
  extraKeys: string[];
  resource: string;
  docId: string;
  number: string;
  readPath: string;
  fields: { label: string; before: unknown; after: unknown }[];
};
export type UndoStatus = "open" | "window_passed" | "cannot" | "undo_waiting" | "undone" | "is_undo";
export type AiChangeRow = {
  id: string;
  at: string;
  userId: string;
  name: string;
  module: string;
  title: string;
  tier: string;
  status: UndoStatus;
  /** Why it cannot be put back automatically (status "cannot"). */
  reason: string;
  /** "field: value, …" — what Undo puts back. */
  putBack: string;
  undoOf: string;
  canUndo: boolean;
};

let _ready: Promise<void> | null = null;
export function ensureUndoTables(db: Db): Promise<void> {
  return memoizeSelfApply(() => _ready, (p) => { _ready = p; }, async () => {
    const stmts = [
      `CREATE TABLE IF NOT EXISTS mcp_ai_changes (
         id          TEXT PRIMARY KEY,
         user_id     TEXT NOT NULL,
         user_name   TEXT NOT NULL,
         done_at     TEXT NOT NULL,
         module      TEXT NOT NULL,
         title       TEXT NOT NULL,
         tier        TEXT NOT NULL,
         plan_json   TEXT,
         reason      TEXT,
         undo_of     TEXT,
         undo_cid    TEXT,
         undone_at   TEXT,
         undone_by   TEXT
       )`,
      `CREATE INDEX IF NOT EXISTS mcp_ai_changes_user_idx ON mcp_ai_changes (user_id, done_at)`,
    ];
    for (const s of stmts) await db.prepare(s).run();
  });
}
export function _resetUndoStoreForTests(): void {
  _ready = null;
}

const str = (r: Obj, ...keys: string[]): string => {
  for (const k of keys) if (r[k] !== undefined && r[k] !== null) return String(r[k]);
  return "";
};
const isTop = (k: string) => !!k && !k.includes(".") && !k.includes("[") && k !== "@data";

/**
 * Can this change be put back, and how? Pure: one PUT / PATCH of one existing
 * record with a read-back, every changed field a plain top-level value whose
 * before-read is known. Anything else → { reason }.
 */
export function undoPlanFor(p: ChangePayload): { plan: UndoPlan } | { reason: string } {
  if (p.undoOf) return { reason: "This is an undo." };
  if ((p.requests ?? []).length !== 1 || (p.docs ?? []).length !== 1) return { reason: "It ran several steps — put it back in Hookka." };
  const req = p.requests[0];
  const d = p.docs[0];
  if (d.createdBy) return { reason: "It created a record — nothing is deleted through the AI; change it in Hookka." };
  if (!["PUT", "PATCH"].includes(req.method)) return { reason: "It was an action (not a field edit) — put it back in Hookka." };
  if (!d.readPath || !d.id) return { reason: "The record cannot be read back, so it cannot be checked." };
  const hit = matchRoute(req.method, req.path);
  if (!hit || hit.route.tier === "never") return { reason: "The AI connector can no longer make this kind of change." };
  if (hit.route.value && hit.route.value.type !== "object") return { reason: "It changed a list setting — put it back in Hookka." };
  if (hit.route.revokes) return { reason: "It changed access — put it back in User Management." };
  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? (req.body as Obj) : null;
  if (!body) return { reason: "It did not send plain fields." };
  const changed = d.fields.filter((f) => !f.watch);
  if (!changed.length) return { reason: "Nothing to put back." };
  const keys = Object.keys(body).sort();
  if (keys.join("|") !== changed.map((f) => f.label).sort().join("|")) return { reason: "It sent more than the fields shown — put it back in Hookka." };
  for (const f of changed) {
    if (f.get !== f.label || !isTop(f.get)) return { reason: "Its fields cannot be read back one by one." };
    if (f.before === undefined) return { reason: `The value of ${fieldWords(f.label)} before the change is not known.` };
    if (hasObjArray(f.before) || hasObjArray(f.intended) || Array.isArray(f.before) || Array.isArray(f.intended)) return { reason: "It changed lines or a list — put it back in Hookka." };
    const empty = f.before === null || f.before === "" || f.before === 0;
    if (empty && (hit.route.noClear ?? []).includes(f.label)) return { reason: `Putting ${fieldWords(f.label)} back would clear it — do it in Hookka.` };
  }
  return {
    plan: {
      method: req.method,
      path: req.path,
      extraKeys: req.extraKeys ?? [],
      resource: d.resource,
      docId: d.id,
      number: d.number || d.id,
      readPath: d.readPath,
      fields: changed.map((f) => ({ label: f.label, before: f.before, after: f.intended })),
    },
  };
}

/**
 * After an AI change ran OK: record it (and, if it can be put back, its
 * reverse plan with the values read back NOW). Never fails the change.
 */
export async function recordAiChange(
  deps: { db: Db; read: ChangeDeps["read"]; userId: string; userName?: string; now?: () => number },
  cid: string,
  p: ChangePayload,
): Promise<void> {
  try {
    await ensureUndoTables(deps.db);
    const u = undoPlanFor(p);
    let plan: UndoPlan | null = "plan" in u ? u.plan : null;
    let reason = "reason" in u ? u.reason : "";
    if (plan) {
      // The values the ERP holds right after the change (it may store them its own way).
      const r = await readFields({ read: deps.read } as ChangeDeps, { resource: plan.resource, id: plan.docId, number: plan.number, readPath: plan.readPath, fields: plan.fields.map((f) => ({ label: f.label, get: f.label, intended: f.after, before: undefined })) });
      if (r.ok) plan = { ...plan, fields: plan.fields.map((f, i) => ({ ...f, after: r.values[i] === undefined ? f.after : r.values[i] })) };
      else {
        plan = null;
        reason = "The record could not be read back after the change.";
      }
    }
    await deps.db
      .prepare(
        `INSERT INTO mcp_ai_changes (id, user_id, user_name, done_at, module, title, tier, plan_json, reason, undo_of)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
      )
      .bind(cid, deps.userId, deps.userName ?? deps.userId, new Date(deps.now?.() ?? Date.now()).toISOString(), p.module, p.title.slice(0, 300), p.gateTier ?? p.tier, plan ? JSON.stringify(plan) : null, reason || null, p.undoOf ?? null)
      .run();
    if (p.undoOf) {
      await deps.db
        .prepare("UPDATE mcp_ai_changes SET undone_at = ?, undone_by = ? WHERE id = ? AND undone_at IS NULL")
        .bind(new Date(deps.now?.() ?? Date.now()).toISOString(), cid, p.undoOf)
        .run();
    }
  } catch (e) {
    console.warn("[mcp-undo] record failed:", e instanceof Error ? e.message : String(e));
  }
}

type Raw = { id: string; userId: string; name: string; at: string; module: string; title: string; tier: string; plan: UndoPlan | null; reason: string; undoOf: string; undoCid: string; undoneAt: string };
function rawOf(r: Obj): Raw {
  let plan: UndoPlan | null = null;
  try {
    const j = str(r, "plan_json", "planJson");
    plan = j ? (JSON.parse(j) as UndoPlan) : null;
  } catch {
    plan = null;
  }
  return {
    id: str(r, "id"),
    userId: str(r, "user_id", "userId"),
    name: str(r, "user_name", "userName"),
    at: str(r, "done_at", "doneAt"),
    module: str(r, "module"),
    title: str(r, "title"),
    tier: str(r, "tier"),
    plan,
    reason: str(r, "reason"),
    undoOf: str(r, "undo_of", "undoOf"),
    undoCid: str(r, "undo_cid", "undoCid"),
    undoneAt: str(r, "undone_at", "undoneAt"),
  };
}

async function undoWaiting(db: Db, cids: string[], now: number): Promise<Set<string>> {
  const ids = cids.filter(Boolean);
  if (!ids.length) return new Set();
  const res = await db
    .prepare(`SELECT id FROM mcp_pending_actions WHERE id IN (${ids.map(() => "?").join(", ")}) AND used_at IS NULL AND cancelled_at IS NULL AND expires_at > ?`)
    .bind(...ids, new Date(now).toISOString())
    .all<Obj>();
  return new Set((res.results ?? []).map((r) => str(r, "id")));
}

const putBackText = (plan: UndoPlan | null) => (plan ? plan.fields.map((f) => `${fieldWords(f.label)}: ${show(f.label, f.before)}`).join(", ").slice(0, 300) : "");

function statusOf(r: Raw, waiting: Set<string>, now: number): { status: UndoStatus; reason: string } {
  if (r.undoOf) return { status: "is_undo", reason: "" };
  if (r.undoneAt) return { status: "undone", reason: "" };
  if (r.undoCid && waiting.has(r.undoCid)) return { status: "undo_waiting", reason: "" };
  if (now - Date.parse(r.at) > UNDO_WINDOW_MS) return { status: "window_passed", reason: "" };
  if (!r.plan) return { status: "cannot", reason: r.reason || "It cannot be put back automatically." };
  return { status: "open", reason: "" };
}

/** Activity › AI changes: the last 30 days, newest first. staffId null = everyone's (Super Admin). */
export async function listAiChanges(db: Db, viewer: { userId: string; superAdmin: boolean }, staffId: string | null, now = Date.now(), limit = 100): Promise<AiChangeRow[]> {
  await ensureUndoTables(db);
  const since = new Date(now - 30 * 86_400_000).toISOString();
  const n = Math.max(1, Math.min(200, limit));
  const res = staffId
    ? await db.prepare("SELECT * FROM mcp_ai_changes WHERE done_at >= ? AND user_id = ? ORDER BY done_at DESC LIMIT ?").bind(since, staffId, n).all<Obj>()
    : await db.prepare("SELECT * FROM mcp_ai_changes WHERE done_at >= ? ORDER BY done_at DESC LIMIT ?").bind(since, n).all<Obj>();
  const rows = (res.results ?? []).map(rawOf);
  const waiting = await undoWaiting(db, rows.map((r) => r.undoCid), now);
  return rows.map((r) => {
    const st = statusOf(r, waiting, now);
    return {
      id: r.id,
      at: r.at,
      userId: r.userId,
      name: r.name,
      module: r.module,
      title: r.title,
      tier: r.tier,
      status: st.status,
      reason: st.reason,
      putBack: putBackText(r.plan),
      undoOf: r.undoOf,
      canUndo: st.status === "open" && (viewer.superAdmin || r.userId === viewer.userId),
    };
  });
}

export type UndoOutcome = { ok: boolean; status: number; text: string; approvalId?: string };

/**
 * Undo (the route has already refused AI tokens): the person who made the
 * change or a Super Admin, within 7 days → the main switch and the switches
 * the original needed → the person's own permission for the route → the
 * record read NOW must still hold what the AI set (else stale) → ONE reverse
 * change, tier high, waiting for this person's Approve. Nothing runs here.
 */
export async function proposeUndo(
  deps: { db: Db; read: ChangeDeps["read"]; can: ChangeDeps["can"]; role: string; userId: string; now?: () => number },
  id: string,
): Promise<UndoOutcome> {
  await ensureUndoTables(deps.db);
  const now = deps.now?.() ?? Date.now();
  const row = await deps.db.prepare("SELECT * FROM mcp_ai_changes WHERE id = ?").bind(id).first<Obj>();
  const superAdmin = deps.role === "SUPER_ADMIN";
  if (!row) return { ok: false, status: 404, text: "Unknown AI change." };
  const r = rawOf(row);
  if (r.userId !== deps.userId && !superAdmin) return { ok: false, status: 404, text: "Unknown AI change." };
  const waiting = await undoWaiting(deps.db, [r.undoCid], now);
  const st = statusOf(r, waiting, now);
  if (st.status === "is_undo") return { ok: false, status: 409, text: "This is already an undo. Make a new change in Hookka if needed." };
  if (st.status === "undone") return { ok: false, status: 409, text: "Already undone." };
  if (st.status === "undo_waiting") return { ok: false, status: 409, text: "An undo of this change is already waiting for your Approve." };
  if (st.status === "window_passed") return { ok: false, status: 410, text: "Undo window passed (7 days). Change it in Hookka." };
  if (st.status === "cannot" || !r.plan) return { ok: false, status: 409, text: `Cannot undo automatically — ${st.reason}` };
  const plan = r.plan;
  const req = { method: plan.method, path: plan.path, body: Object.fromEntries(plan.fields.map((f) => [f.label, f.before])) as Obj, extraKeys: plan.extraKeys };
  const fence = changeRequestAllowed(req);
  if (!fence.ok) return { ok: false, status: 400, text: `Cannot undo — ${fence.error}` };
  // The reverse is gated by the higher of the original's tier and its OWN tier
  // (#1778 review): putting CANCELLED back, isActive false or a money field is
  // high even when the change it reverses was normal.
  const tier: Tier = r.tier === "high" || callTier(fence.route, req.body).tier === "high" ? "high" : "normal";
  const mainOff = await kindAllowed(deps.db, "change");
  if (mainOff) return { ok: false, status: 403, text: mainOff };
  const off = await moduleAllowed(deps.db, r.module, tier);
  if (off) return { ok: false, status: 403, text: off };
  const lacks = await missingRoutePermission(deps, fence.route);
  if (lacks) return { ok: false, status: 403, text: `Cannot undo — your account does not have permission to ${permissionWords(lacks)}. Ask a Super Admin for access.` };
  const doc: DocWatch = {
    resource: plan.resource,
    id: plan.docId,
    number: plan.number,
    readPath: plan.readPath,
    fields: plan.fields.map((f) => ({ label: f.label, get: f.label, intended: f.before, before: undefined as unknown })),
  };
  const cur = await readFields({ read: deps.read } as ChangeDeps, doc);
  if (!cur.ok) return { ok: false, status: cur.status, text: `Cannot undo — ${plan.number} ${cur.error}.` };
  const moved = plan.fields.map((f, i) => ({ f, v: cur.values[i] })).filter(({ f, v }) => !same(v, f.after));
  if (moved.length) {
    return {
      ok: false,
      status: 409,
      text: `Cannot undo — ${plan.number} was changed after the AI's change (${moved.map(({ f, v }) => `${fieldWords(f.label)}: the AI set ${show(f.label, f.after)}, now ${show(f.label, v)}`).join("; ")}). Change it in Hookka.`,
    };
  }
  doc.fields.forEach((f, i) => {
    f.before = cur.values[i];
  });
  const payload: ChangePayload = {
    name: "undo_change",
    module: r.module,
    tier: "high",
    gateTier: tier,
    requests: [req],
    docs: [doc],
    title: `Undo: ${r.title.replace(/\.$/, "")}.`,
    notes: [`Puts back what was there before the AI change on ${r.at.slice(0, 10)}. The original change stays in the history.`],
    undoOf: r.id,
  };
  const summary = changeSummary(payload);
  const pend = await createAwaitingChange(deps.db, { userId: deps.userId, payload, summary }, now);
  await deps.db.prepare("UPDATE mcp_ai_changes SET undo_cid = ? WHERE id = ?").bind(pend.id, r.id).run();
  return { ok: true, status: 202, text: "Undo prepared. It waits for your Approve in Approvals.", approvalId: pend.id };
}
