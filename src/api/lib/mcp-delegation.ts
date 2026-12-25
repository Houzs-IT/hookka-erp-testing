// ---------------------------------------------------------------------------
// mcp-delegation.ts — "Away? Let someone approve for you" (AI Connector PR C,
// owner 2026-12-17, design Main.dc.html › Approvals).
//
// A person (the owner) picks ONE colleague (the delegate), an end date at most
// 30 days ahead and an optional note. While that is active the delegate sees
// the owner's high-risk AI changes that wait for an Approve in their own
// Approvals tab ("for <owner>") and may Approve / Reject them. Rules, all
// enforced here on the server (tests/mcp-delegation.test.mjs):
//
//   * AI tokens never: create, stop, list, approve or reject — every entry
//     point takes `viaAiToken` and refuses it.
//   * The delegate runs the change in THEIR OWN session: the route reads,
//     writes and permission checks are theirs. Before the item is claimed the
//     delegate must hold the ERP permission of every call (checked again at
//     approve time, not at delegation time), and runChange checks it again.
//   * Never delegated: payroll / payslips / pay rules / penalties / hour
//     deductions / advances, payment vouchers, and anything whose route is
//     salary / payroll-tier in the write catalog. Fail closed: a call that is
//     not in the catalog is not delegable.
//   * The owner can stop it at any time (immediate: every check reads the row
//     again); it ends by itself at the end of the chosen day (Malaysia time).
//   * One hop only, never a chain: the delegate sees only rows whose user_id
//     IS the owner. A delegate who is away themselves (has their own active
//     delegation) cannot be picked.
//   * Audit: delegation start / stop, and every delegated decision records
//     both the owner and the approver (audit row + mcp_delegated_decisions).
//
// Tables (runtime self-apply; migrations-postgres/0264 is the record):
//   mcp_approval_delegations  one row per delegation; never deleted — a stop
//                             sets stopped_at / stopped_by.
//   mcp_delegated_decisions   one row per Approve / Reject made for someone.
// ---------------------------------------------------------------------------
import { memoizeSelfApply } from "./self-apply";
import { approvalsFor, ensureActionTables, isWaitingApproval, rejectApproval, type ApprovalRow } from "./mcp-actions";
import { matchRoute, missingRoutePermission, type ChangePayload } from "./mcp-change";
import { makeRedactor, REDACTION_RULES } from "./mcp-access";
import { HIDDEN_MONEY } from "./mcp-masked-money";
import { NEVER_SHOWN_KEY, stripNeverShown } from "./audit-modules";

type Db = D1Database;
type Obj = Record<string, unknown>;

export const MAX_DELEGATION_DAYS = 30;
export const NOTE_MAX = 300;
export const AI_TOKEN_REFUSED = "Only you can do this, in Hookka itself — never through an AI app.";

const str = (r: Obj | null | undefined, ...keys: string[]): string => {
  if (!r) return "";
  for (const k of keys) {
    const v = r[k];
    if (v !== undefined && v !== null && v !== "") return String(v);
  }
  return "";
};
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});

// ── storage ─────────────────────────────────────────────────────────────────

let _ready: Promise<void> | null = null;

export const DELEGATION_DDL = [
  `CREATE TABLE IF NOT EXISTS mcp_approval_delegations (
     id          TEXT PRIMARY KEY,
     owner_id    TEXT NOT NULL,
     delegate_id TEXT NOT NULL,
     note        TEXT,
     starts_at   TEXT NOT NULL,
     ends_at     TEXT NOT NULL,
     created_at  TEXT NOT NULL,
     stopped_at  TEXT,
     stopped_by  TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS mcp_approval_delegations_owner_idx ON mcp_approval_delegations (owner_id, stopped_at)`,
  `CREATE INDEX IF NOT EXISTS mcp_approval_delegations_delegate_idx ON mcp_approval_delegations (delegate_id, stopped_at)`,
  `CREATE TABLE IF NOT EXISTS mcp_delegated_decisions (
     id            TEXT PRIMARY KEY,
     delegation_id TEXT NOT NULL,
     action_id     TEXT NOT NULL,
     owner_id      TEXT NOT NULL,
     delegate_id   TEXT NOT NULL,
     decision      TEXT NOT NULL,
     ok            INTEGER NOT NULL,
     status        INTEGER,
     title         TEXT,
     note          TEXT,
     at            TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS mcp_delegated_decisions_owner_idx ON mcp_delegated_decisions (owner_id, at)`,
];

export function ensureDelegationTables(db: Db): Promise<void> {
  return memoizeSelfApply(() => _ready, (p) => { _ready = p; }, async () => {
    for (const s of DELEGATION_DDL) await db.prepare(s).run();
  });
}

export function _resetDelegationStoreForTests(): void {
  _ready = null;
}

function newId(prefix: string): string {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  return prefix + Array.from(a).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export type Delegation = { id: string; ownerId: string; delegateId: string; note: string; startsAt: string; endsAt: string; createdAt: string; stoppedAt: string; stoppedBy: string };

function rowToDelegation(r: Obj): Delegation {
  return {
    id: str(r, "id"),
    ownerId: str(r, "owner_id", "ownerId"),
    delegateId: str(r, "delegate_id", "delegateId"),
    note: str(r, "note"),
    startsAt: str(r, "starts_at", "startsAt"),
    endsAt: str(r, "ends_at", "endsAt"),
    createdAt: str(r, "created_at", "createdAt"),
    stoppedAt: str(r, "stopped_at", "stoppedAt"),
    stoppedBy: str(r, "stopped_by", "stoppedBy"),
  };
}

const COLS = "id, owner_id, delegate_id, note, starts_at, ends_at, created_at, stopped_at, stopped_by";

/** The owner's delegation that is active NOW (not stopped, started, not past its end), or null. */
export async function activeDelegationOf(db: Db, ownerId: string, now = Date.now()): Promise<Delegation | null> {
  await ensureDelegationTables(db);
  const iso = new Date(now).toISOString();
  const r = await db
    .prepare(`SELECT ${COLS} FROM mcp_approval_delegations WHERE owner_id = ? AND stopped_at IS NULL AND starts_at <= ? AND ends_at > ? ORDER BY created_at DESC LIMIT 1`)
    .bind(ownerId, iso, iso)
    .first<Obj>();
  return r ? rowToDelegation(r) : null;
}

/** The delegations active NOW in which this person is the delegate. */
export async function delegationsToMe(db: Db, delegateId: string, now = Date.now()): Promise<Delegation[]> {
  await ensureDelegationTables(db);
  const iso = new Date(now).toISOString();
  const res = await db
    .prepare(`SELECT ${COLS} FROM mcp_approval_delegations WHERE delegate_id = ? AND stopped_at IS NULL AND starts_at <= ? AND ends_at > ? ORDER BY created_at DESC LIMIT 20`)
    .bind(delegateId, iso, iso)
    .all<Obj>();
  return (res.results ?? []).map(rowToDelegation);
}

/** The one active delegation owner → delegate, or null (re-read on every decision: a Stop takes effect at once). */
async function activeBetween(db: Db, ownerId: string, delegateId: string, now: number): Promise<Delegation | null> {
  const d = await activeDelegationOf(db, ownerId, now);
  return d && d.delegateId === delegateId ? d : null;
}

// ── pure: end date ──────────────────────────────────────────────────────────

const YMD = /^\d{4}-\d{2}-\d{2}$/;
/** Today in Malaysia (UTC+8), YYYY-MM-DD. */
export const myToday = (now: number): string => new Date(now + 8 * 3600_000).toISOString().slice(0, 10);

/**
 * "Until" is a day: the delegation ends at the END of that day, Malaysia time.
 * It must be today or later and at most 30 days ahead.
 */
export function endOfDayMy(ymd: string, now: number): { ok: true; endsAt: string } | { ok: false; error: string } {
  if (!YMD.test(ymd) || Number.isNaN(Date.parse(`${ymd}T00:00:00Z`))) return { ok: false, error: "Pick the last day (YYYY-MM-DD)." };
  const today = myToday(now);
  if (ymd < today) return { ok: false, error: "The last day cannot be in the past." };
  const last = new Date(Date.parse(`${today}T00:00:00Z`) + MAX_DELEGATION_DAYS * 86_400_000).toISOString().slice(0, 10);
  if (ymd > last) return { ok: false, error: `At most ${MAX_DELEGATION_DAYS} days ahead (until ${last} at the latest).` };
  const end = Date.parse(`${ymd}T00:00:00+08:00`) + 86_400_000;
  return { ok: true, endsAt: new Date(end).toISOString() };
}

// ── pure: what may never be handed over ─────────────────────────────────────

/** Modules whose changes are pay: never delegated (owner 2026-12-17). */
export const NEVER_DELEGATED_MODULES = new Set(["payroll", "payslips", "pay-rules", "payroll-hour-deductions", "worker-penalties", "employee-advances"]);
const NEVER_DELEGATED_PATH = /payment-vouchers|payroll|payslip|salary|salaries|wage|commission|pay-rules/i;
/** A catalog reason that marks a route salary / payroll-tier ("(payroll)", "salary / payroll", "worker details, salary and bank"). */
const NEVER_DELEGATED_REASON = /\(payroll\)|salary|payslip|\bpayroll\)/i;

/** Why this change can never be approved by someone else, or "" when it can. Fails closed. */
export function notDelegableReason(payload: unknown): string {
  const p = obj(payload) as Partial<ChangePayload>;
  const reqs = Array.isArray(p.requests) ? p.requests : [];
  if (!reqs.length) return "it has nothing to run";
  if (NEVER_DELEGATED_MODULES.has(String(p.module ?? ""))) return "payroll changes are never handed over";
  if (String(p.name ?? "") === "propose_attachment") return "an attachment stays with the person who gave the file";
  for (const q of reqs) {
    if (q && typeof q === "object" && "upload" in q && (q as { upload?: unknown }).upload) return "an attachment stays with the person who gave the file";
    const path = String(q?.path ?? "");
    if (NEVER_DELEGATED_PATH.test(path)) return /payment-vouchers/i.test(path) ? "payment vouchers are never handed over" : "payroll and salary changes are never handed over";
    const hit = matchRoute(String(q?.method ?? ""), path);
    if (!hit) return "it is not a change the AI connector knows";
    if (NEVER_DELEGATED_MODULES.has(hit.route.module)) return "payroll changes are never handed over";
    if (NEVER_DELEGATED_REASON.test(hit.route.reason ?? "")) return "payroll and salary changes are never handed over";
  }
  return "";
}

// ── start / stop ────────────────────────────────────────────────────────────

export type Actor = { userId: string; viaAiToken: boolean; role?: string };
export type AuditFn = (e: { resource: string; resourceId: string; action: string; before: Obj | null; after: Obj }) => Promise<void>;
type Fail = { ok: false; status: number; error: string };
const fail = (status: number, error: string): Fail => ({ ok: false, status, error });

/** An active, signed-in-able account of the same company (the shape a route passes in). */
export type Colleague = { id: string; name: string; active: boolean };

export async function startDelegation(
  deps: { db: Db; audit: AuditFn; colleague: (id: string) => Promise<Colleague | null>; now?: () => number },
  actor: Actor,
  args: Obj,
): Promise<{ ok: true; delegation: Delegation } | Fail> {
  if (actor.viaAiToken) return fail(403, AI_TOKEN_REFUSED);
  if (!actor.userId) return fail(401, "Sign in first.");
  const now = deps.now?.() ?? Date.now();
  const delegateId = str(args, "delegateId", "delegate_id").trim();
  if (!delegateId) return fail(400, "Pick the colleague who approves for you.");
  if (delegateId === actor.userId) return fail(400, "Pick someone other than yourself.");
  const end = endOfDayMy(str(args, "until", "endsOn").trim(), now);
  if (!end.ok) return fail(400, end.error);
  const note = str(args, "note").trim().slice(0, NOTE_MAX);
  const who = await deps.colleague(delegateId);
  if (!who || !who.active) return fail(400, "That colleague is not an active account.");
  // No chains: someone who is away themselves cannot take over your approvals.
  const theirs = await activeDelegationOf(deps.db, delegateId, now);
  if (theirs) return fail(409, `${who.name} is away too (their approvals go to someone else until ${theirs.endsAt.slice(0, 10)}). Pick someone else.`);
  const mine = await activeDelegationOf(deps.db, actor.userId, now);
  if (mine) return fail(409, "You already have someone approving for you. Stop that first.");
  const iso = new Date(now).toISOString();
  const d: Delegation = { id: newId("mcpd_"), ownerId: actor.userId, delegateId, note, startsAt: iso, endsAt: end.endsAt, createdAt: iso, stoppedAt: "", stoppedBy: "" };
  await deps.db
    .prepare(`INSERT INTO mcp_approval_delegations (id, owner_id, delegate_id, note, starts_at, ends_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(d.id, d.ownerId, d.delegateId, d.note || null, d.startsAt, d.endsAt, d.createdAt)
    .run();
  await deps.audit({ resource: "ai-connector", resourceId: `delegation:${d.id}`, action: "create", before: null, after: { delegation: "started", ownerId: d.ownerId, delegateId: d.delegateId, delegateName: who.name, endsAt: d.endsAt, note: d.note } });
  return { ok: true, delegation: d };
}

/** The owner's Stop: takes effect at once (every decision re-reads the row). Only the owner can stop their own. */
export async function stopDelegation(deps: { db: Db; audit: AuditFn; now?: () => number }, actor: Actor, id: string): Promise<{ ok: true } | Fail> {
  if (actor.viaAiToken) return fail(403, AI_TOKEN_REFUSED);
  if (!/^mcpd_[a-f0-9]{24}$/.test(id)) return fail(400, "Unknown delegation.");
  await ensureDelegationTables(deps.db);
  const iso = new Date(deps.now?.() ?? Date.now()).toISOString();
  const r = await deps.db
    .prepare(`UPDATE mcp_approval_delegations SET stopped_at = ?, stopped_by = ? WHERE id = ? AND owner_id = ? AND stopped_at IS NULL RETURNING delegate_id`)
    .bind(iso, actor.userId, id, actor.userId)
    .first<Obj>();
  if (!r) return fail(404, "Nothing to stop: it already ended, or it is not yours.");
  await deps.audit({ resource: "ai-connector", resourceId: `delegation:${id}`, action: "update", before: { delegation: "active" }, after: { delegation: "stopped", ownerId: actor.userId, delegateId: str(r, "delegate_id", "delegateId"), stoppedAt: iso } });
  return { ok: true };
}

// ── what the delegate sees ──────────────────────────────────────────────────

export type DelegatedRow = { row: ApprovalRow; owner: { id: string; name: string }; delegationId: string; endsAt: string; blocked: string };

/**
 * The owners' waiting changes this person may decide now: one hop (rows whose
 * user_id IS an owner who delegated to them), still waiting, delegable.
 * `blocked` says why this person cannot approve one (their own ERP permission).
 */
export async function delegatedWaiting(
  deps: { db: Db; can: (r: string, a: string) => Promise<boolean>; role: string; nameOf: (id: string) => Promise<string>; now?: () => number },
  actor: Actor,
): Promise<DelegatedRow[]> {
  if (actor.viaAiToken) return [];
  const now = deps.now?.() ?? Date.now();
  const out: DelegatedRow[] = [];
  for (const d of await delegationsToMe(deps.db, actor.userId, now)) {
    if (d.ownerId === actor.userId) continue;
    const name = (await deps.nameOf(d.ownerId)) || d.ownerId;
    for (const row of await approvalsFor(deps.db, d.ownerId, now)) {
      if (!isWaitingApproval(row, now)) continue;
      if (notDelegableReason(row.payload)) continue;
      out.push({ row, owner: { id: d.ownerId, name }, delegationId: d.id, endsAt: d.endsAt, blocked: await permissionGap(deps, row.payload) });
    }
  }
  return out;
}

/** How many owners' changes wait for this person as a delegate (the top-bar badge). */
export async function delegatedWaitingCount(db: Db, delegateId: string, now = Date.now()): Promise<number> {
  let n = 0;
  for (const d of await delegationsToMe(db, delegateId, now)) {
    if (d.ownerId === delegateId) continue;
    n += (await approvalsFor(db, d.ownerId, now)).filter((r) => isWaitingApproval(r, now) && !notDelegableReason(r.payload)).length;
  }
  return n;
}

/** The ERP permission this person lacks for any call of the change ("" = they hold them all). */
export async function permissionGap(deps: { can: (r: string, a: string) => Promise<boolean>; role: string }, payload: unknown): Promise<string> {
  const p = obj(payload) as Partial<ChangePayload>;
  for (const q of Array.isArray(p.requests) ? p.requests : []) {
    const hit = matchRoute(String(q.method), String(q.path));
    if (!hit) return "a call the AI connector does not know";
    const lacks = await missingRoutePermission({ can: deps.can, role: deps.role }, hit.route);
    if (lacks) return `the ${lacks} permission`;
  }
  return "";
}

// ── the delegate's decision ─────────────────────────────────────────────────

type PendingInfo = { ownerId: string; kind: string; payload: unknown; waiting: boolean };

async function pendingInfo(db: Db, id: string, now: number): Promise<PendingInfo | null> {
  await ensureActionTables(db);
  const r = await db
    .prepare(`SELECT user_id, kind, payload_json, awaiting_since, used_at, cancelled_at, expires_at FROM mcp_pending_actions WHERE id = ?`)
    .bind(id)
    .first<Obj>();
  if (!r) return null;
  let payload: unknown = {};
  try {
    payload = JSON.parse(str(r, "payload_json", "payloadJson") || "{}");
  } catch {
    payload = {};
  }
  const waiting = !!str(r, "awaiting_since", "awaitingSince") && !str(r, "used_at", "usedAt") && !str(r, "cancelled_at", "cancelledAt") && Date.parse(str(r, "expires_at", "expiresAt")) > now;
  return { ownerId: str(r, "user_id", "userId"), kind: str(r, "kind"), payload, waiting };
}

export type DecideDeps = {
  db: Db;
  can: (r: string, a: string) => Promise<boolean>;
  role: string;
  audit: AuditFn;
  /** The real in-app Approve, run in the DELEGATE's session but claiming the OWNER's row (approveInApp with userId = owner). */
  approveAs: (ownerId: string, id: string) => Promise<{ ok: boolean; status: number; text: string }>;
  now?: () => number;
};

export type DecideOutcome = { ok: boolean; status: number; text: string; ownerId?: string };

/**
 * A delegate's Approve / Reject of an owner's waiting change. Every rule is
 * checked again here, at decision time: not an AI token, the row is someone
 * else's and still waiting, a delegation owner → this person is active NOW,
 * the change may be handed over, and (approve) this person holds the ERP
 * permission of every call — before the row is claimed, so a refusal leaves
 * it waiting for the owner.
 */
export async function decideAsDelegate(deps: DecideDeps, actor: Actor, id: string, decision: "approve" | "reject"): Promise<DecideOutcome> {
  if (actor.viaAiToken) return { ok: false, status: 403, text: AI_TOKEN_REFUSED };
  if (!/^mcpa_[a-f0-9]{24}$/.test(id)) return { ok: false, status: 400, text: "Unknown approval." };
  await ensureDelegationTables(deps.db);
  const now = deps.now?.() ?? Date.now();
  const info = await pendingInfo(deps.db, id, now);
  if (!info || !info.waiting || info.kind !== "change") return { ok: false, status: 404, text: "This change is no longer waiting." };
  if (info.ownerId === actor.userId) return { ok: false, status: 400, text: "This is your own change: approve it in your own list." };
  const d = await activeBetween(deps.db, info.ownerId, actor.userId, now);
  if (!d) return { ok: false, status: 403, text: "You are not approving for this person (the hand-over was stopped or has ended)." };
  const never = notDelegableReason(info.payload);
  if (never) return { ok: false, status: 403, text: `Only the person themselves can decide this: ${never}.` };
  const title = str(obj(info.payload), "title").slice(0, 300);
  let o: { ok: boolean; status: number; text: string };
  if (decision === "approve") {
    const gap = await permissionGap(deps, info.payload);
    if (gap) return { ok: false, status: 403, text: `You can't approve this: the ERP requires ${gap}, which you don't hold. It stays waiting for the person.` };
    o = await deps.approveAs(info.ownerId, id);
  } else {
    const done = await rejectApproval(deps.db, id, info.ownerId, now);
    o = done ? { ok: true, status: 200, text: "Rejected. Nothing was changed." } : { ok: false, status: 404, text: "This change is no longer waiting." };
  }
  // Both names, whatever the outcome (an approve the ERP refused is still a decision that was tried).
  if (o.ok || decision === "approve") {
    const iso = new Date(now).toISOString();
    await deps.db
      .prepare(`INSERT INTO mcp_delegated_decisions (id, delegation_id, action_id, owner_id, delegate_id, decision, ok, status, title, note, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(newId("mcpdd_"), d.id, id, info.ownerId, actor.userId, decision, o.ok ? 1 : 0, o.status, title || null, o.text.slice(0, 300), iso)
      .run();
    await deps.audit({ resource: "ai-connector", resourceId: `approval:${id}`, action: decision, before: null, after: { decidedFor: info.ownerId, decidedBy: actor.userId, delegationId: d.id, ok: o.ok, status: o.status, title } });
  }
  return { ...o, ownerId: info.ownerId };
}

/** The owner's view: decisions made for them in the last 30 days (newest first). */
export async function decisionsForOwner(db: Db, ownerId: string, now = Date.now()): Promise<{ actionId: string; delegateId: string; decision: string; ok: boolean; title: string; note: string; at: string }[]> {
  await ensureDelegationTables(db);
  const res = await db
    .prepare(`SELECT action_id, delegate_id, decision, ok, title, note, at FROM mcp_delegated_decisions WHERE owner_id = ? AND at >= ? ORDER BY at DESC LIMIT 50`)
    .bind(ownerId, new Date(now - 30 * 86_400_000).toISOString())
    .all<Obj>();
  return (res.results ?? []).map((r) => ({
    actionId: str(r, "action_id", "actionId"),
    delegateId: str(r, "delegate_id", "delegateId"),
    decision: str(r, "decision"),
    ok: Number(str(r, "ok")) === 1,
    title: str(r, "title"),
    note: str(r, "note"),
    at: str(r, "at"),
  }));
}

// ── what the delegate may SEE of the owner's change (review 2026-12-17) ─────
// The before-read and the request body were taken with the OWNER's access.
// A delegate sees them through their own access instead:
//   * blocked (lacks the permission to approve) or cannot read the module:
//     the title, the owner and the reason only — no values at all;
//   * otherwise every money / cost / salary value their role may not read
//     shows as "hidden (no access)" (the connector's own makeRedactor rules),
//     and the free-text lines and notes are left out (they can carry values
//     a key-based redactor cannot see).

export const HIDDEN_VALUE = HIDDEN_MONEY;
const REDACT_PERMS = [...new Set(REDACTION_RULES.flatMap((r) => r.unlock))];

type View = Record<string, unknown> & { pairs?: unknown; requests?: unknown; lines?: unknown; notes?: unknown; calls?: unknown; module?: unknown };

/** The delegate's own key test: true when their role may not read a value under this key. */
async function hiddenKeyTest(can: (r: string, a: string) => Promise<boolean>, module: string): Promise<(key: string) => boolean> {
  const got = new Map<string, boolean>();
  for (const p of REDACT_PERMS) got.set(p, await can(p.split(":")[0], p.split(":")[1]));
  const redact = makeRedactor((q) => got.get(q) === true, module ? [module] : []);
  return (key: string) => redact({ [key]: 1 }).removed.size > 0;
}

function maskDeep(v: unknown, hidden: (k: string) => boolean, depth = 0): unknown {
  if (depth > 40) return null;
  if (Array.isArray(v)) return v.map((x) => maskDeep(x, hidden, depth + 1));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Obj)) out[k] = hidden(k) ? HIDDEN_VALUE : maskDeep(x, hidden, depth + 1);
    return out;
  }
  return v;
}

/** Before → after pairs without any field that is never shown (bank account, IC, passport, secrets). */
export function neverShownPairs<T extends Obj>(pairs: T[]): T[] {
  // Both the label shown and the stored field code (`key`) are tested.
  return pairs.filter((p) => [p.field, p.key].every((f) => !NEVER_SHOWN_KEY.test(String(f ?? "").replace(/\s+/g, "")) && !NEVER_SHOWN_KEY.test(String(f ?? "").replace(/\s+/g, "_"))));
}

/** "RM 1,234.50" in a title → hidden: the title was written with the owner's access. */
const maskRm = (t: string): string => t.replace(/RM\s?-?[\d,]+(?:\.\d+)?/gi, HIDDEN_VALUE);

/** A row of the owner's, shaped for the delegate's eyes (see above). */
export async function viewForDelegate(view: View, blocked: string, can: (r: string, a: string) => Promise<boolean>): Promise<View> {
  const module = String(view.module ?? "");
  const canRead = !!module && (await can(module, "read"));
  if (blocked || !canRead) {
    return { ...view, title: maskRm(String(view.title ?? "")), summary: "", pairs: [], lines: [], notes: [], requests: [], sent: [], calls: [], valuesHidden: true, blocked: blocked || `read access to ${module || "this module"}` };
  }
  const hidden = await hiddenKeyTest(can, module);
  // Bank account numbers, IC / passport numbers, secrets: never shown to anyone here (audit-modules NEVER_SHOWN_KEY).
  const pairs = neverShownPairs(Array.isArray(view.pairs) ? (view.pairs as Obj[]) : []).map((p) =>
    [p.field, p.key].some((f) => hidden(String(f ?? "").replace(/\s+/g, ""))) ? { ...p, before: HIDDEN_VALUE, after: HIDDEN_VALUE } : p,
  );
  const requests = (Array.isArray(view.requests) ? (view.requests as Obj[]) : []).map((q) => ({ ...q, body: maskDeep(stripNeverShown(q.body).value, hidden) }));
  const title = hidden("amountSen") ? maskRm(String(view.title ?? "")) : String(view.title ?? "");
  return { ...view, title, summary: "", pairs, requests, sent: [], lines: [], notes: [] };
}
