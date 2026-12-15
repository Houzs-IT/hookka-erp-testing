// ---------------------------------------------------------------------------
// mcp-approvals.ts — AI Connector round 5 (owner 2026-12-15): approvals through
// the connector, as the person, through the same route catalog as every other
// change (mcp-change.ts). Nothing here writes: each builder returns a
// ChangePayload that confirm_action (normal tier) or the person's Approve in
// Hookka (high tier) runs later.
//
//   pending_approvals         everything waiting for THIS person's decision,
//                             read as them (sources they cannot decide on are
//                             left out, not shown as an error)
//   approve / reject          {kind, id} from pending_approvals, or {path} of
//                             any catalogued approve / reject route
//   approve_time_adjustment   POST /api/working-hour-entries/nonprod-requests/:id/approve
//                             {approvedHours} — the approved minutes may be
//                             less than the worker asked for, never more
//   reject_time_adjustment    POST .../nonprod-requests/:id/reject {reason}
//   propose_public_holiday_add PUT /api/kv-config/public_holidays — the list
//                             grows by the dates given; removing one is a
//                             delete and is never offered
// ---------------------------------------------------------------------------
import { docOf, matchRoute, type ChangeDeps, type ChangePayload, type ChangeRequest, type DocWatch } from "./mcp-change";

type Obj = Record<string, unknown>;
type Built = { ok: true; payload: ChangePayload; warnings: string[] } | { ok: false; error: string; status: number };
type Reader = (path: string, query?: Obj) => Promise<{ status: number; body: unknown }>;

const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const s = (v: unknown): string => (v === undefined || v === null ? "" : String(v));
const pick = (r: Obj, ...k: string[]): string => {
  for (const key of k) if (s(r[key])) return s(r[key]);
  return "";
};
const SAFE = /^[A-Za-z0-9._-]{1,80}$/;
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const bad = (error: string, status = 400): Built => ({ ok: false, error, status });
const rm = (sen: unknown) => (typeof sen === "number" && Number.isFinite(sen) ? `RM ${(sen / 100).toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "");

/** The rows of a list reply: {data: [...]} or a bare array. */
export function rowsOf(body: unknown): Obj[] {
  const b = body as unknown;
  const list = Array.isArray(b) ? b : Array.isArray(obj(b).data) ? (obj(b).data as unknown[]) : Array.isArray(obj(obj(b).data).items) ? (obj(obj(b).data).items as unknown[]) : [];
  return list.map(obj);
}

export type PendingItem = {
  kind: string;
  id: string;
  number: string;
  what: string;
  detail: string;
  requestedBy: string;
  requestedAt: string;
  /** What approve does here (e.g. a payment voucher's next rung: check, then approve). */
  approveDoes: string;
  canReject: boolean;
  risk: "normal" | "high";
};

type Decision = { method: string; path: string; body: Obj | null; serverKeys?: string[]; fields: { label: string; get: string; intended: unknown; before: unknown }[]; note?: string };

/** One kind of thing that waits for someone's approval in Hookka. */
type Source = {
  kind: string;
  label: string;
  module: string;
  list: { path: string; query?: Obj };
  /** The permission that decides it (the person must hold it for the item to be theirs to decide). */
  decide: [string, string];
  pending: (r: Obj) => boolean;
  item: (r: Obj) => Omit<PendingItem, "kind" | "risk" | "canReject">;
  approve: (r: Obj, args: Obj, who: string) => Decision | string;
  reject?: (r: Obj, args: Obj, who: string) => Decision | string;
  /** For a source whose next rung needs a different permission (payment vouchers). */
  decideFor?: (r: Obj) => [string, string];
  /** The field of the list row that must be unchanged when the decision runs (default status; a pending-only list: id). */
  watchKey?: string;
};

const reasonOf = (args: Obj) => s(args.reason ?? args.note).trim().slice(0, 1000);

export const APPROVAL_SOURCES: Source[] = [
  {
    kind: "time_adjustment",
    label: "Time adjustment request (non-production / extra production hours)",
    module: "working-hour-entries",
    list: { path: "/api/working-hour-entries/nonprod-requests", query: { status: "PENDING" } },
    decide: ["attendance", "update"],
    pending: (r) => s(r.status) === "PENDING",
    item: (r) => {
      const mins = Math.round((Number(r.hours) || 0) * 60);
      return {
        id: s(r.id),
        number: s(r.id),
        what: `${s(r.kind) === "ADD_PROD" ? "Extra production time" : "Non-production hours"}: ${pick(r, "workerName", "workerId")} · ${s(r.date)} · ${s(r.departmentCode)} · ${mins} min (${s(r.hours)} h)`,
        detail: s(r.note).slice(0, 200),
        requestedBy: pick(r, "workerName", "workerId"),
        requestedAt: s(r.createdAt),
        approveDoes: "approve (optionally fewer minutes than asked)",
      };
    },
    approve: (r, args) => {
      const asked = Number(r.hours) || 0;
      const rawMin = args.approved_minutes ?? args.approvedMinutes;
      let hours = asked;
      if (rawMin !== undefined && rawMin !== null && s(rawMin).trim() !== "") {
        const m = Number(rawMin);
        if (!Number.isFinite(m) || m <= 0) return "approved_minutes must be a number of minutes above 0.";
        if (m > Math.round(asked * 60) + 1e-9) return `Cannot approve more than the ${Math.round(asked * 60)} minutes requested.`;
        hours = Math.round((m / 60) * 100) / 100;
        if (hours <= 0) return "approved_minutes is too small (the ERP keeps hours to 2 decimals: at least 1 minute).";
      }
      return {
        method: "POST",
        path: `/api/working-hour-entries/nonprod-requests/${s(r.id)}/approve`,
        body: hours === asked ? {} : { approvedHours: hours },
        fields: [
          { label: "status", get: "status", intended: "APPROVED", before: "PENDING" },
          { label: "approved minutes", get: "approvedMinutes", intended: Math.round(hours * 60), before: Math.round(asked * 60) },
        ],
        note: hours === asked ? undefined : `Approves ${Math.round(hours * 60)} of the ${Math.round(asked * 60)} minutes asked (${hours} h; the ERP keeps hours to 2 decimals).`,
      };
    },
    reject: (r, args) => {
      const reason = reasonOf(args);
      if (!reason) return "A reason is required to reject a time adjustment (the worker sees it on their phone).";
      return {
        method: "POST",
        path: `/api/working-hour-entries/nonprod-requests/${s(r.id)}/reject`,
        body: { reason },
        fields: [
          { label: "status", get: "status", intended: "REJECTED", before: "PENDING" },
          { label: "reason", get: "rejectReason", intended: reason, before: "" },
        ],
      };
    },
  },
  {
    kind: "purchase_order",
    label: "Purchase order sent, waiting to be confirmed",
    module: "purchase-orders",
    list: { path: "/api/purchase-orders" },
    decide: ["purchase-orders", "approve"],
    pending: (r) => s(r.status) === "SUBMITTED",
    item: (r) => ({
      id: s(r.id),
      number: pick(r, "poNo", "id"),
      what: `Purchase order ${pick(r, "poNo", "id")} · ${pick(r, "supplierName", "supplier")}${rm(r.totalSen) ? ` · ${rm(r.totalSen)}` : ""}`,
      detail: pick(r, "expectedDate") ? `expected ${pick(r, "expectedDate")}` : "",
      requestedBy: pick(r, "createdByName", "createdBy"),
      requestedAt: pick(r, "orderDate", "createdAt", "created_at"),
      approveDoes: 'mark it Confirmed (SUBMITTED → CONFIRMED), the PO page\'s "Mark Confirmed"',
    }),
    approve: (r) => ({
      method: "PUT",
      path: `/api/purchase-orders/${s(r.id)}`,
      body: { status: "CONFIRMED", ...(pick(r, "updatedAt", "updated_at") ? { expectedUpdatedAt: pick(r, "updatedAt", "updated_at") } : {}) },
      fields: [{ label: "status", get: "status", intended: "CONFIRMED", before: undefined }],
    }),
  },
  {
    kind: "leave",
    label: "Leave application",
    module: "leaves",
    list: { path: "/api/leaves", query: { status: "PENDING" } },
    decide: ["leaves", "update"],
    pending: (r) => s(r.status) === "PENDING",
    item: (r) => ({
      id: s(r.id),
      number: s(r.id),
      what: `Leave: ${pick(r, "workerName", "workerId")} · ${s(r.type)} · ${s(r.startDate)} to ${s(r.endDate)} (${s(r.days)} day(s))`,
      detail: s(r.reason).slice(0, 200),
      requestedBy: pick(r, "workerName", "workerId"),
      requestedAt: pick(r, "createdAt"),
      approveDoes: "approve the leave",
    }),
    approve: (r, _a, who) => ({
      method: "PUT",
      path: `/api/leaves/${s(r.id)}`,
      body: { status: "APPROVED", approvedBy: who },
      serverKeys: ["approvedBy"],
      fields: [{ label: "status", get: "status", intended: "APPROVED", before: "PENDING" }],
    }),
    reject: (r, _a, who) => ({
      method: "PUT",
      path: `/api/leaves/${s(r.id)}`,
      body: { status: "REJECTED", approvedBy: who },
      serverKeys: ["approvedBy"],
      fields: [{ label: "status", get: "status", intended: "REJECTED", before: "PENDING" }],
    }),
  },
  {
    kind: "worker_penalty",
    label: "Worker penalty waiting for approval",
    module: "worker-penalties",
    list: { path: "/api/worker-penalties", query: { status: "PENDING_APPROVAL" } },
    decide: ["worker-penalties", "approve"],
    pending: (r) => s(r.status) === "PENDING_APPROVAL",
    item: (r) => ({
      id: s(r.id),
      number: pick(r, "penaltyNo", "penalty_no", "id"),
      what: `Worker penalty ${pick(r, "penaltyNo", "penalty_no", "id")}${pick(r, "title", "reason") ? ` · ${pick(r, "title", "reason").slice(0, 80)}` : ""}${rm(r.totalSen ?? r.amountSen) ? ` · ${rm(r.totalSen ?? r.amountSen)}` : ""}`,
      detail: pick(r, "period", "payrollPeriod"),
      requestedBy: pick(r, "createdByName", "createdBy", "created_by"),
      requestedAt: pick(r, "submittedAt", "submitted_at"),
      approveDoes: "approve the penalty (it goes into that payroll month)",
    }),
    approve: (r) => ({ method: "POST", path: `/api/worker-penalties/${s(r.id)}/approve`, body: null, fields: [{ label: "status", get: "status", intended: "APPROVED", before: "PENDING_APPROVAL" }] }),
    reject: (r, args) => ({
      method: "POST",
      path: `/api/worker-penalties/${s(r.id)}/reject`,
      body: reasonOf(args) ? { reason: reasonOf(args) } : {},
      fields: [{ label: "status", get: "status", intended: "DRAFT", before: "PENDING_APPROVAL" }],
    }),
  },
  {
    kind: "service_case",
    label: "Service case waiting for approval (exchange / general)",
    module: "service-cases",
    list: { path: "/api/service-cases/approvals" },
    decide: ["service-cases", "approve"],
    watchKey: "id",
    pending: () => true,
    item: (r) => ({
      id: s(r.id),
      number: pick(r, "caseNo", "id"),
      what: `Service case ${pick(r, "caseNo", "id")} · ${s(r.kind) || "GENERAL"} · ${pick(r, "customerName")}`,
      detail: [s(r.issue), s(r.note)].filter(Boolean).join(" — ").slice(0, 200),
      requestedBy: s(r.requestedBy),
      requestedAt: s(r.requestedAt),
      approveDoes: "approve the request",
    }),
    approve: (r, args) => ({
      method: "POST",
      path: `/api/service-cases/${s(r.id)}/approval/approve`,
      body: reasonOf(args) ? { note: reasonOf(args) } : {},
      fields: [{ label: "approval", get: "approvalStatus", intended: "APPROVED", before: "PENDING" }],
    }),
    reject: (r, args) => ({
      method: "POST",
      path: `/api/service-cases/${s(r.id)}/approval/reject`,
      body: reasonOf(args) ? { note: reasonOf(args) } : {},
      fields: [{ label: "approval", get: "approvalStatus", intended: "REJECTED", before: "PENDING" }],
    }),
  },
  {
    kind: "payment_voucher",
    label: "Payment voucher waiting to be checked or approved",
    module: "accounting",
    list: { path: "/api/accounting/payment-vouchers" },
    decide: ["accounting", "check"],
    decideFor: (r) => (pick(r, "approvalState", "approval_state") === "CHECKED" ? ["accounting", "approve"] : ["accounting", "check"]),
    pending: (r) => s(r.status) !== "VOID" && ["PREPARED", "CHECKED"].includes(pick(r, "approvalState", "approval_state")),
    item: (r) => {
      const state = pick(r, "approvalState", "approval_state");
      return {
        id: s(r.id),
        number: pick(r, "pvNo", "id"),
        what: `Payment voucher ${pick(r, "pvNo", "id")} · ${pick(r, "payee", "payTo", "partyName")} · ${rm(r.amountSen ?? r.totalSen)} · ${state}`,
        detail: pick(r, "date"),
        requestedBy: pick(r, "preparedBy", "prepared_by"),
        requestedAt: pick(r, "preparedAt", "prepared_at"),
        approveDoes: state === "CHECKED" ? "approve (posts it)" : "check (the step before approve)",
      };
    },
    approve: (r) => {
      const state = pick(r, "approvalState", "approval_state");
      return {
        method: "POST",
        path: `/api/accounting/payment-vouchers/${s(r.id)}/approval`,
        body: { action: state === "CHECKED" ? "approve" : "check" },
        fields: [{ label: "approval", get: "approvalState", intended: state === "CHECKED" ? "APPROVED" : "CHECKED", before: state }],
      };
    },
    reject: (r, args) => {
      const reason = reasonOf(args);
      if (!reason) return "Give the reason the voucher goes back to draft.";
      return {
        method: "POST",
        path: `/api/accounting/payment-vouchers/${s(r.id)}/approval`,
        body: { action: "reject", reason },
        fields: [{ label: "approval", get: "approvalState", intended: "DRAFT", before: pick(r, "approvalState", "approval_state") }],
      };
    },
  },
];

const KINDS = APPROVAL_SOURCES.map((x) => x.kind);

/**
 * pending_approvals: every source the person may decide on, read as them.
 * A source they cannot read or decide is skipped (listed in `notChecked`).
 */
export async function pendingApprovals(read: Reader, can: (r: string, a: string) => Promise<boolean>): Promise<{ items: PendingItem[]; notChecked: string[]; problems: string[] }> {
  const items: PendingItem[] = [];
  const notChecked: string[] = [];
  const problems: string[] = [];
  await Promise.all(
    APPROVAL_SOURCES.map(async (src) => {
      const mayAny = src.decideFor ? (await can("accounting", "check")) || (await can("accounting", "approve")) : await can(src.decide[0], src.decide[1]);
      if (!mayAny) {
        notChecked.push(src.label);
        return;
      }
      const r = await read(src.list.path, src.list.query);
      if (r.status === 403) {
        notChecked.push(src.label);
        return;
      }
      if (r.status !== 200) {
        problems.push(`${src.label}: could not be read (HTTP ${r.status})`);
        return;
      }
      for (const row of rowsOf(r.body)) {
        if (!src.pending(row)) continue;
        if (src.decideFor) {
          const [res, act] = src.decideFor(row);
          if (!(await can(res, act))) continue;
        }
        const route = matchRoute(...decisionRoute(src, row));
        items.push({ kind: src.kind, ...src.item(row), canReject: !!src.reject, risk: route?.route.tier === "high" ? "high" : "normal" });
      }
    }),
  );
  items.sort((a, b) => (a.requestedAt < b.requestedAt ? -1 : 1));
  return { items, notChecked: notChecked.sort(), problems };
}

function decisionRoute(src: Source, row: Obj): [string, string] {
  const d = src.approve(row, {}, "");
  return typeof d === "string" ? ["POST", "/"] : [d.method, d.path];
}

/** The row an approve / reject is about, read as the person from the source's own list (it must still be waiting). */
async function findPending(deps: ChangeDeps, src: Source, id: string): Promise<{ ok: true; row: Obj } | { ok: false; error: string; status: number }> {
  const r = await deps.read(src.list.path, src.list.query);
  if (r.status === 403) return { ok: false, error: `You don't have access to ${src.label.toLowerCase()}s.`, status: 403 };
  if (r.status !== 200) return { ok: false, error: `${src.label} could not be read (HTTP ${r.status}).`, status: r.status };
  const lc = id.toLowerCase();
  const row = rowsOf(r.body).find((x) => s(x.id).toLowerCase() === lc || pick(x, "poNo", "pvNo", "caseNo", "penaltyNo", "penalty_no").toLowerCase() === lc);
  if (!row) return { ok: false, error: `No ${src.label.toLowerCase()} "${id}" found. Use pending_approvals for the list.`, status: 404 };
  if (!src.pending(row)) return { ok: false, error: `${src.item(row).what} is no longer waiting (${s(row.status) || pick(row, "approvalState", "approval_state")}).`, status: 409 };
  return { ok: true, row };
}

/** The source's own list, read again when the decision runs: the row must still be the one the person saw (else 409). */
function watchOf(src: Source, row: Obj): { readPath: string; field: DocWatch["fields"][number] } {
  const q = src.list.query ? `?${new URLSearchParams(Object.entries(src.list.query).map(([k, v]) => [k, s(v)])).toString()}` : "";
  const key = src.watchKey ?? "status";
  return { readPath: `${src.list.path}${q}`, field: { label: key === "id" ? "still waiting" : key, get: `data[id=${s(row.id)}].${key}`, intended: undefined, before: undefined, watch: true } };
}

function payloadFor(src: Source, row: Obj, d: Decision, verb: "Approve" | "Reject", toolName: string): ChangePayload {
  const it = src.item(row);
  const req: ChangeRequest = { method: d.method, path: d.path, body: d.body, ...(d.serverKeys ? { serverKeys: d.serverKeys } : {}) };
  const w = watchOf(src, row);
  // The decision's own lines are shown only (get ""); the row's status is what is checked again.
  const doc: DocWatch = { resource: src.module, id: s(row.id), number: it.number, readPath: w.readPath, fields: [...d.fields.map((f) => ({ ...f, get: "" })), w.field] };
  return {
    name: toolName,
    module: src.module,
    tier: "normal",
    requests: [req],
    docs: [doc],
    title: `${verb}: ${it.what}${verb === "Approve" ? ` — ${it.approveDoes}` : ""}.`,
    ...(d.note ? { notes: [d.note] } : {}),
  };
}

async function decide(deps: ChangeDeps & { userName?: string }, args: Obj, verb: "Approve" | "Reject", toolName: string, fixedKind?: string): Promise<Built> {
  const kind = fixedKind ?? s(args.kind).trim();
  const id = s(args.id ?? args.number ?? args.number_or_id).trim();
  if (!kind && s(args.path)) return decideByPath(deps, args, verb, toolName);
  const src = APPROVAL_SOURCES.find((x) => x.kind === kind);
  if (!src) return bad(`Give kind (one of ${KINDS.join(", ")}) and id from pending_approvals — or the path of an approve / reject route.`);
  if (!SAFE.test(id)) return bad("Give the id (or number) from pending_approvals.");
  if (verb === "Reject" && !src.reject) return bad(`${src.label} has no reject in the ERP. Leave it, or change / cancel it in the ERP.`);
  const f = await findPending(deps, src, id);
  if (!f.ok) return f;
  const fn = verb === "Approve" ? src.approve : src.reject!;
  const d = fn(f.row, args, s(deps.userName) || "AI connector");
  if (typeof d === "string") return bad(d);
  return { ok: true, payload: payloadFor(src, f.row, d, verb, toolName), warnings: [] };
}

const APPROVE_TAIL = /^(approve|approval|confirm|accept|check)$/;
const DECISION_KEYS = new Set(["reason", "note", "notes", "comment", "remarks", "action"]);
const REJECT_TAIL = /^(reject|decline)$/;

/** approve / reject {path, body}: any catalogued route whose last word is an approve / reject. */
async function decideByPath(deps: ChangeDeps, args: Obj, verb: "Approve" | "Reject", toolName: string): Promise<Built> {
  const path = s(args.path).trim().split("?")[0];
  if (!path.startsWith("/api/") || path.split("/").some((x) => x === ".." || x === ".")) return bad("path must be an ERP API path.");
  const method = s(args.method || "POST").toUpperCase();
  const hit = matchRoute(method, path);
  if (!hit) return bad(`${method} ${path} is not a write route of this ERP.`, 404);
  const tail = hit.route.path.split("/").filter((x) => x && !x.startsWith(":")).pop() ?? "";
  if (!(verb === "Approve" ? APPROVE_TAIL : REJECT_TAIL).test(tail)) return bad(`${method} ${hit.route.path} is not an ${verb.toLowerCase()} route. Use propose_change for other changes.`);
  const raw = args.body === undefined || args.body === null ? {} : args.body;
  if (typeof raw !== "object" || Array.isArray(raw)) return bad("body must be a JSON object.");
  // Only the decision itself (a reason / note, a PV's approve / check / reject) — every other change goes
  // through propose_change and its own fence (review 2026-12-15: approve {path, body} must not widen it).
  const body: Obj = {};
  for (const [k, v] of Object.entries(raw as Obj)) {
    if (!DECISION_KEYS.has(k)) return bad(`approve / reject by path takes only ${[...DECISION_KEYS].join(", ")} in the body — "${k}" is not a decision. Use propose_change for other changes.`);
    if (k === "action" && !/^(approve|check|reject|confirm)$/.test(s(v))) return bad("action must be approve, check, reject or confirm.");
    if (typeof v !== "string" && typeof v !== "number") return bad(`"${k}" must be a text.`);
    body[k] = typeof v === "string" ? v.slice(0, 1000) : v;
  }
  const id = Object.values(hit.params)[0] ?? "";
  const readPath = hit.route.beforePath ? hit.route.beforePath.replace(/:(\w+)(\{[^}]+\})?/g, (_m, n: string) => hit.params[n] ?? "") : "";
  const watch = readPath ? [{ label: "status", get: "status", intended: undefined, before: undefined, watch: true }] : [];
  return {
    ok: true,
    payload: {
      name: toolName,
      module: hit.route.module,
      tier: hit.route.tier === "high" ? "high" : "normal",
      requests: [{ method, path, body }],
      docs: [{ resource: hit.route.module, id, number: id, readPath, fields: [...watch, ...Object.entries(body).map(([k, v]) => ({ label: k, get: "", intended: v, before: undefined }))] }],
      title: `${verb}: ${method} ${path}${hit.route.label ? ` (${hit.route.label})` : ""}.`,
      aiBody: true,
    },
    warnings: readPath ? [] : ["This route has no read-back in the ERP, so its state before cannot be shown or checked again."],
  };
}

export const buildApprove = (deps: ChangeDeps, args: Obj) => decide(deps, args, "Approve", "approve");
export const buildReject = (deps: ChangeDeps, args: Obj) => decide(deps, args, "Reject", "reject");
export const buildApproveTimeAdjustment = (deps: ChangeDeps, args: Obj) => decide(deps, args, "Approve", "approve_time_adjustment", "time_adjustment");
export const buildRejectTimeAdjustment = (deps: ChangeDeps, args: Obj) => decide(deps, args, "Reject", "reject_time_adjustment", "time_adjustment");

// ── Public holidays (Employees page): add only ──────────────────────────────

export const PUBLIC_HOLIDAYS_PATH = "/api/kv-config/public_holidays";

export async function buildPublicHolidayAdd(deps: ChangeDeps, args: Obj): Promise<Built> {
  const raw = Array.isArray(args.dates) ? (args.dates as unknown[]) : [args.date];
  const dates = [...new Set(raw.map((d) => s(d).trim().slice(0, 10)).filter(Boolean))];
  if (!dates.length) return bad("Give date (YYYY-MM-DD), or dates for several.");
  if (dates.length > 60) return bad("At most 60 dates at once.");
  for (const d of dates) if (!YMD.test(d) || Number.isNaN(Date.parse(`${d}T00:00:00Z`))) return bad(`"${d}" is not a date YYYY-MM-DD.`);
  const cur = await deps.read(PUBLIC_HOLIDAYS_PATH);
  if (cur.status === 403) return bad("You don't have access to the public holiday list.", 403);
  if (cur.status !== 200) return bad(`The public holiday list could not be read (HTTP ${cur.status}).`, cur.status);
  const data = obj(cur.body).data;
  const now = Array.isArray(data) ? data.map(s).filter((d) => YMD.test(d)) : [];
  const fresh = dates.filter((d) => !now.includes(d));
  if (!fresh.length) return bad(`${dates.join(", ")} ${dates.length > 1 ? "are" : "is"} already in the public holiday list.`, 409);
  const next = [...now, ...fresh].sort();
  const name = s(args.name).trim().slice(0, 80);
  return {
    ok: true,
    payload: {
      name: "propose_public_holiday_add",
      module: "kv-config",
      tier: "normal",
      requests: [{ method: "PUT", path: PUBLIC_HOLIDAYS_PATH, body: next }],
      docs: [{ resource: "kv-config", id: "public_holidays", number: "Public holidays", readPath: PUBLIC_HOLIDAYS_PATH, fields: [{ label: "public holidays", get: "@data", intended: next, before: undefined }] }],
      title: `Add public holiday${fresh.length > 1 ? "s" : ""} ${fresh.join(", ")}${name ? ` (${name})` : ""} — payroll, leave days and working-day counts then skip ${fresh.length > 1 ? "them" : "it"}.`,
      notes: [`The list goes from ${now.length} to ${next.length} dates. Only adds — removing a holiday is done in the ERP (Employees page).`],
    },
    warnings: dates.length > fresh.length ? [`Already in the list, left as is: ${dates.filter((d) => now.includes(d)).join(", ")}.`] : [],
  };
}

/** The named approval tools, for mcp-change-wrappers.ts WRAPPERS. */
export const APPROVAL_WRAPPERS: Record<string, (deps: ChangeDeps, args: Obj) => Promise<Built>> = {
  approve: buildApprove,
  reject: buildReject,
  approve_time_adjustment: buildApproveTimeAdjustment,
  reject_time_adjustment: buildRejectTimeAdjustment,
  propose_public_holiday_add: buildPublicHolidayAdd,
};

/** Which module switch each tool needs to be listed ("" = any module switched on). */
export const APPROVAL_WRAPPER_MODULE: Record<string, string> = {
  approve: "",
  reject: "",
  approve_time_adjustment: "working-hour-entries",
  reject_time_adjustment: "working-hour-entries",
  propose_public_holiday_add: "kv-config",
};

export { docOf };
