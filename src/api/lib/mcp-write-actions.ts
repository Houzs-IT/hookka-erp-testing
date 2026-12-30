// ---------------------------------------------------------------------------
// mcp-write-actions.ts — AI Connector round 4b: write actions (owner approved
// 2026-11-26 「那些也ok」). Same pattern as the meeting / email actions
// (lib/mcp-actions.ts): propose → the person sees a summary → confirm_action →
// ONE call to the ERP's OWN existing write route, in-process, as the person.
//
//   propose_mail_reply   POST /api/mail-center/threads/:id/reply  (mail-center:create)
//                        — with afterMessageId, so the route's reply guard
//                        refuses if a colleague replied after the proposal;
//                        `force` is never sent.
//   propose_note         PUT /api/purchase-orders/:id {notes}      (purchase-orders:update)
//                        — appends one "[Note …]" line, the same way the PO
//                        page appends its cancel / close annotations;
//                        PUT /api/service-cases/:id {actionLog}    (service-cases:update)
//                        — appends one "Action taken" entry, the same body the
//                        case page's Action log saves.
//   propose_po_approval  PUT /api/purchase-orders/:id {status: "CONFIRMED"}
//                        (purchase-orders:update + purchase-orders:approve) —
//                        the PO page's "Mark Confirmed" on a SUBMITTED PO.
//
// Not offered (no comment / remark / activity endpoint in the ERP): notes on a
// sales order (only the full edit PUT, which locks once production starts and
// rewrites the header) and on a production order (its PUT / PATCH has no notes
// field). Never: payments, stock, prices, deletes, payroll.
//
// Everything here is pure or takes its I/O through `ActionDeps`, so the whole
// propose → confirm path is unit-tested with fakes (tests/mcp-4bc.test.mjs).
// routes/mcp.ts supplies the real deps (readValue as the person, the armed
// in-process write, hasPermission, emitAudit).
// ---------------------------------------------------------------------------
import { tellUnusualUse } from "./mcp-usage-notice";
import {
  actionTarget,
  actionWeight,
  confirmedSince,
  consumePendingAction,
  createPendingAction,
  describeOutcome,
  finishPendingAction,
  kindAllowed,
  myDayStartIso,
  peekPendingAction,
  peekPendingKind,
  readMailboxes,
  markAwaitingApproval,
  approvalRefusal,
  claimApproval, releaseApproval,
  approvalsFor,
  isWaitingApproval,
  rejectApproval,
  APPROVAL_WAIT,
  type ActionKind,
} from "./mcp-actions";
import { codeWords, companyName, dateWords, permissionWords, plainText } from "./mcp-words";
import { buildGenericChange, changeLines, changeSummary, closingLine, switchTierOf, moduleAllowed, runChange, shownPath, type AuditEntry, type ChangePayload } from "./mcp-change";
import { WRAPPERS } from "./mcp-change-wrappers";
import { recordAiChange } from "./mcp-undo";
import { BULK_TOOL, buildBulkChange, bulkSummary, bulkWeight, runBulkChange } from "./mcp-bulk";
import { bulkGateRows, checkProposal } from "./mcp-propose-checks";
import { refusalOf, type TrialResult } from "./mcp-trial";
import { actionBodyAllowed, allowlistedAction } from "./mcp-inner";
import { parseAddressList, replyRecipients, type ThreadMessageLite } from "./mail-threading";

type Db = D1Database;
type Obj = Record<string, unknown>;

export const MAX_NOTE = 2000;
export const MAX_REPLY = 20_000;
const SAFE_REF = /^[A-Za-z0-9._-]{1,80}$/;

const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? (v as unknown[]).map(obj) : []);
const s = (v: unknown): string => (v === undefined || v === null ? "" : String(v));
const cut = (t: string, n: number) => (t.length > n ? t.slice(0, n - 1) + "…" : t);
const data = (body: unknown): Obj => {
  const b = obj(body);
  return b.success !== undefined && b.data !== undefined ? obj(b.data) : b;
};
const rm = (sen: unknown): string | null => {
  const n = Number(sen);
  return sen === undefined || sen === null || !Number.isFinite(n) ? null : `RM ${(n / 100).toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

export type WriteKind = "mail_reply" | "po_note" | "case_note" | "po_approval";
export type Proposal = { ok: true; payload: Obj; summary: string; target: string; warnings: string[] } | { ok: false; error: string; status?: number };

// ── pure: picking the record ────────────────────────────────────────────────

/** A /api/search reply → the id of the `kind` hit whose number (label) or id matches, or the only hit. */
export function pickSearchHit(searchBody: unknown, kind: "purchase_order" | "service_case", query: string): string | null {
  const q = query.trim().toLowerCase();
  const items = arr(obj(obj(searchBody).data).groups)
    .filter((g) => s(g.kind) === kind)
    .flatMap((g) => arr(g.items));
  const exact = items.find((it) => s(it.label).toLowerCase() === q || s(it.id).toLowerCase() === q);
  if (exact) return s(exact.id) || null;
  return items.length === 1 ? s(items[0].id) || null : null;
}

// ── pure: mail reply ────────────────────────────────────────────────────────

export type ThreadView = {
  id: string;
  subject: string;
  mailbox: string;
  status: string;
  newestMessageId: string | null;
  messages: (ThreadMessageLite & { id: string })[];
  lastFrom: string;
  lastAt: string;
  lastText: string;
};

/** GET /api/mail-center/threads/:id → what the proposal needs (never stored whole). */
export function readThread(body: unknown): ThreadView | null {
  const b = obj(body);
  const t = obj(b.thread);
  if (!s(t.id)) return null;
  const messages = arr(b.messages).map((m) => ({
    id: s(m.id),
    direction: s(m.direction),
    fromAddress: s(m.fromAddress),
    toAddresses: Array.isArray(m.toAddresses) ? (m.toAddresses as unknown[]).map(String) : [],
    ccAddresses: Array.isArray(m.ccAddresses) ? (m.ccAddresses as unknown[]).map(String) : [],
    messageId: s(m.messageId) || null,
    referenceIds: s(m.referenceIds) || null,
    createdAt: s(m.createdAt),
    _text: s(m.textBody),
    _fromName: s(m.fromName),
  }));
  const newest = messages.slice().sort((a, b2) => (a.createdAt < b2.createdAt ? 1 : a.createdAt > b2.createdAt ? -1 : 0))[0];
  return {
    id: s(t.id),
    subject: s(t.subject) || "(no subject)",
    mailbox: s(t.mailboxAddress).toLowerCase(),
    status: s(t.status),
    newestMessageId: newest ? newest.id : null,
    messages: messages.map(({ _text: _t, _fromName: _f, ...m }) => m),
    lastFrom: newest ? newest._fromName || newest.fromAddress : "",
    lastAt: newest ? newest.createdAt : "",
    lastText: newest ? cut(newest._text.replace(/\s+/g, " ").trim(), 300) : "",
  };
}

/**
 * propose_mail_reply. The route computes the recipients itself (the newest
 * correspondent); the summary shows that same computation (replyRecipients) so
 * the person sees who it goes to. A From the person names must be one of their
 * own live mailboxes (the route would silently fall back otherwise).
 */
export function buildMailReplyProposal(args: Obj, thread: ThreadView, mailboxesBody: unknown): Proposal {
  const text = s(args.body ?? args.text).trim();
  if (!text) return { ok: false, error: "Write the reply's message (body)." };
  if (text.length > MAX_REPLY) return { ok: false, error: `The reply is too long (at most ${MAX_REPLY} characters).` };
  const live = readMailboxes(mailboxesBody).filter((m) => m.active);
  const asked = s(args.from_mailbox ?? args.fromMailbox).trim().toLowerCase();
  let fromAddress = "";
  if (asked) {
    if (!live.some((m) => m.address === asked)) {
      return { ok: false, error: `You may not send from ${asked}. You can send from: ${live.map((m) => m.address).join(", ") || "none"}.` };
    }
    fromAddress = asked;
  }
  const from = fromAddress || thread.mailbox;
  const r = replyRecipients(thread.messages, "reply", [from, thread.mailbox].filter(Boolean));
  const to = parseAddressList(r.to);
  if (to.length === 0) return { ok: false, error: "This thread has no correspondent to reply to." };
  const body: Obj = { text, ...(thread.newestMessageId ? { afterMessageId: thread.newestMessageId } : {}), ...(fromAddress ? { fromAddress } : {}) };
  const subject = /^re:/i.test(thread.subject) ? thread.subject : `Re: ${thread.subject}`;
  const summary =
    `Reply in Mail Center to the thread "${cut(thread.subject, 120)}" (mailbox ${thread.mailbox || "—"}).\n` +
    `From: ${from || "the thread's mailbox"}\nTo: ${to.join(", ")}\nSubject: ${subject}\n` +
    (thread.lastText ? `Replying to ${thread.lastFrom || "the last message"}: "${thread.lastText}"\n` : "") +
    `Message:\n${cut(text, 1500)}\n` +
    "If a colleague replies to this thread before you confirm, it will NOT be sent (Mail Center's reply guard).";
  return {
    ok: true,
    payload: { ref: thread.id, body },
    summary,
    target: writeTarget("mail_reply", { ref: thread.id, to, subject: thread.subject }),
    warnings: thread.status && thread.status !== "open" ? [`The thread is ${thread.status}.`] : [],
  };
}

// ── pure: notes ─────────────────────────────────────────────────────────────

export type PoView = { id: string; poNo: string; status: string; supplier: string; notes: string; updatedAt: string; totalSen: unknown; expectedDate: string; lines: number };

export function readPo(body: unknown): PoView | null {
  const d = data(body);
  if (!s(d.id)) return null;
  return {
    id: s(d.id),
    poNo: s(d.poNo) || s(d.id),
    status: s(d.status),
    supplier: s(d.supplierName),
    notes: s(d.notes),
    updatedAt: s(d.updatedAt ?? d.updated_at),
    totalSen: "totalSen" in d ? d.totalSen : undefined,
    expectedDate: s(d.expectedDate).slice(0, 10),
    lines: Array.isArray(d.items) ? (d.items as unknown[]).length : 0,
  };
}

export type CaseView = { id: string; caseNo: string; status: string; customer: string; actionLog: Obj[] };

export function readCase(body: unknown): CaseView | null {
  const d = data(body);
  if (!s(d.id)) return null;
  return { id: s(d.id), caseNo: s(d.caseNo) || s(d.id), status: s(d.status), customer: s(d.customerName), actionLog: arr(d.actionLog) };
}

/** The note text the person asked for: one line, capped. */
export function noteText(args: Obj): { ok: true; text: string } | { ok: false; error: string } {
  const text = s(args.note ?? args.text).replace(/\s+/g, " ").trim();
  if (!text) return { ok: false, error: "Write the note." };
  if (text.length > MAX_NOTE) return { ok: false, error: `The note is too long (at most ${MAX_NOTE} characters).` };
  return { ok: true, text };
}

/** "[Note 2026-11-27 Lim Wei (via AI Connector): …]" — the PO page's own annotation style. */
export function poNoteLine(text: string, who: string, today: string): string {
  return `[Note ${today} ${who || "staff"} (via AI Connector): ${text}]`;
}

/** The PO's notes with one line appended (PO page: `${po.notes}\n${annotation}`). */
export function appendPoNote(existing: string, line: string): string {
  return existing ? `${existing}\n${line}` : line;
}

/** One "Action taken" entry, the shape the service-case page saves. */
export function caseLogEntry(text: string, who: string, today: string, nowIso: string, rand: string): Obj {
  return { id: `act-${rand}`, date: today, description: `${text} (via AI Connector)`, createdAt: nowIso, createdByName: who };
}

export function buildPoNoteProposal(args: Obj, po: PoView): Proposal {
  const t = noteText(args);
  if (!t.ok) return t;
  return {
    ok: true,
    payload: { ref: po.id, text: t.text },
    summary: `Add a note to purchase order ${po.poNo} (${po.supplier || "no supplier"}, ${codeWords(po.status)}):\nCompany: ${companyName(null)}\n"${t.text}"\nIt is added to the end of the PO's notes with today's date and your name.\n${closingLine("normal")}`,
    target: writeTarget("po_note", { ref: po.id, number: po.poNo }),
    warnings: [],
  };
}

export function buildCaseNoteProposal(args: Obj, kase: CaseView): Proposal {
  const t = noteText(args);
  if (!t.ok) return t;
  return {
    ok: true,
    payload: { ref: kase.id, text: t.text },
    summary: `Add to service case ${kase.caseNo} (${kase.customer || "no customer"}, ${codeWords(kase.status)}) under "Action taken":\nCompany: ${companyName(null)}\n"${t.text}"\nIt is dated today, with your name.\n${closingLine("normal")}`,
    target: writeTarget("case_note", { ref: kase.id, number: kase.caseNo }),
    warnings: [],
  };
}

// ── pure: PO approval ───────────────────────────────────────────────────────

export function buildPoApprovalProposal(po: PoView): Proposal {
  if (po.status !== "SUBMITTED") {
    return { ok: false, status: 409, error: `Purchase order ${po.poNo} is ${po.status ? codeWords(po.status) : "in an unknown state"}. Only a submitted purchase order can be approved (the PO page's "Mark Confirmed").` };
  }
  const value = rm(po.totalSen);
  return {
    ok: true,
    payload: { ref: po.id, expectedUpdatedAt: po.updatedAt },
    summary:
      `Approve purchase order ${po.poNo}${po.supplier ? ` (${po.supplier})` : ""}: mark it Confirmed, the same as "Mark Confirmed" on the PO page.\n` +
      `Company: ${companyName(null)}\n` +
      `- Status: ${codeWords(po.status)} -> Confirmed\n` +
      `Supplier: ${po.supplier || "—"} · ${po.lines} line(s)${value ? ` · ${value}` : ""}${po.expectedDate ? ` · expected ${dateWords(po.expectedDate)}` : ""}.\n` +
      "If anyone changes this PO before you confirm, it will not be approved.\n" +
      closingLine("normal"),
    target: writeTarget("po_approval", { ref: po.id, number: po.poNo }),
    warnings: [],
  };
}

// ── pure: log line + outcome ────────────────────────────────────────────────

/** The call-log line: kind + which record. Never a message body or note text. */
export function writeTarget(kind: WriteKind, p: Obj): string {
  if (kind === "mail_reply") {
    const to = Array.isArray(p.to) ? (p.to as unknown[]).map(String).join(", ") : "";
    return `mail_reply: thread ${s(p.ref)}${to ? ` to ${cut(to, 80)}` : ""}${p.subject ? ` — ${cut(s(p.subject), 60)}` : ""}`;
  }
  const label = kind === "case_note" ? "service case" : "purchase order";
  return `${kind}: ${label} ${s(p.number) || s(p.ref)}`;
}

/** What the ERP's own route answered, in plain words. A 403 is the ERP's own refusal. */
export function describeWriteOutcome(kind: ActionKind, status: number, body: unknown): { ok: boolean; text: string } {
  if (kind === "meeting" || kind === "email") return describeOutcome(kind, status, body);
  const b = obj(body);
  const err = typeof b.error === "string" ? b.error : "";
  const refused = status !== 403 ? "" : b.missingPermission ? `your account does not have permission to ${permissionWords(s(b.missingPermission))}. Ask a Super Admin for access` : `Hookka refused it${err && err !== "Forbidden" ? `: ${plainText(err)}` : ". Ask a Super Admin for access"}`;
  const answered = err ? `Hookka answered: ${plainText(err)}` : "Hookka could not save it. Try again; if it happens again, tell IT";
  if (kind === "mail_reply") {
    if (status >= 200 && status < 300) return { ok: true, text: `Reply sent${b.queued ? " (the mail provider was busy, so it is queued and retried automatically)" : ""}. It is in the thread in Mail Center.` };
    if (status === 409 && b.code === "already_replied") return { ok: false, text: `Not sent — ${s(b.by) || "a colleague"} already replied${b.at ? ` at ${dateWords(s(b.at))}` : ""}. Read their reply first; propose again if you still want to send.` };
    return { ok: false, text: `Not sent — ${(refused || answered).replace(/[.!]$/, "")}.` };
  }
  const what = kind === "po_approval" ? "Not approved" : "Not saved";
  if (status >= 200 && status < 300) {
    const d = obj(b.data);
    const no = (k: string) => (s(d[k]) ? ` ${s(d[k])}` : "");
    if (kind === "po_approval") return { ok: true, text: `Purchase order${no("poNo")} approved — it is now Confirmed.` };
    if (kind === "po_note") return { ok: true, text: `Note added to purchase order${no("poNo")}.` };
    return { ok: true, text: `Note added to service case${no("caseNo")} under "Action taken".` };
  }
  if (status === 409) return { ok: false, text: `${what} — the record was changed by someone else after you saw it. Propose it again.` };
  return { ok: false, text: `${what} — ${(refused || answered).replace(/[.!]$/, "")}.` };
}

// ── the propose → confirm path (I/O through deps) ───────────────────────────

export type Reply = { status: number; body: unknown };
export type ActionDeps = {
  db: Db;
  tokenId: string;
  userId: string;
  userName: string;
  /** A GET as the person (routes/mcp.ts readValue: module gate → inner GET → redaction). */
  read: (path: string, query?: Obj) => Promise<Reply>;
  /** The ONE armed in-process write, as the person (routes/mcp.ts innerAction). */
  write: (actionId: string, req: { method: string; path: string; body: unknown; upload?: import("./mcp-attachments").UploadSpec }) => Promise<Reply>;
  /** The same request tried without saving (lib/mcp-trial.ts); not set or null = not tried. */
  tryOut?: (req: { method: string; path: string; body: unknown; upload?: unknown }) => Promise<TrialResult | null>;
  /** The ERP's own permission check (rbac.ts hasPermission). */
  can: (resource: string, action: string) => Promise<boolean>;
  /** The ERP audit trail for a route that does not write one itself. */
  audit?: (kind: WriteKind, ref: string, after: Obj) => Promise<void>;
  /** Round 5: one audit row (who, before, after, via ai-connector, confirmationId) per changed document. */
  auditEntry?: (e: AuditEntry) => Promise<void>;
  /** The person's role (a route that only Super Admin may call is refused up front). */
  role?: string;
  /** The ERP's own address, for links in answers. */
  origin?: string;
  /** Run a bulk change in parts of about this long (lib/mcp-bulk.ts BULK_SLICE_MS); not set = to the end. */
  sliceMs?: number;
  /** The app's own address for the in-app Approve link (env APP_URL, else the request origin). */
  appOrigin?: string;
  now?: () => number;
};
/** more: a bulk change ran one part and has rows left (continueBulk runs the next). */
/** waits: an earlier production step is still open; nothing was saved and the change still waits for Approve. */
export type Outcome = { ok: boolean; text: string; status: number; target: string; more?: boolean; waits?: true };

const myToday = (now: number) => new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
const rand6 = () => Math.random().toString(36).slice(2, 8).padEnd(6, "0");

/** The ERP permission each write kind needs, exactly as its route checks it. */
export const WRITE_PERMISSIONS: Record<WriteKind, [string, string][]> = {
  mail_reply: [["mail-center", "create"]],
  po_note: [["purchase-orders", "update"]],
  case_note: [["service-cases", "update"]],
  po_approval: [["purchase-orders", "update"], ["purchase-orders", "approve"]],
};

async function missingPermission(deps: ActionDeps, kind: WriteKind): Promise<string | null> {
  for (const [r, a] of WRITE_PERMISSIONS[kind]) if (!(await deps.can(r, a))) return `${r}:${a}`;
  return null;
}

/** Find a PO / service case by id, `kind:id` or number, as the person. */
async function findRecord(deps: ActionDeps, kind: "purchase_order" | "service_case", raw: string): Promise<{ ok: true; body: unknown } | { ok: false; error: string; status: number }> {
  const api = kind === "purchase_order" ? "/api/purchase-orders" : "/api/service-cases";
  const label = kind === "purchase_order" ? "purchase order" : "service case";
  const q = raw.trim();
  if (!q || q.length > 80) return { ok: false, error: `Give the ${label} number.`, status: 400 };
  const prefixed = new RegExp(`^${kind}:([A-Za-z0-9._-]{1,80})$`).exec(q);
  let id = prefixed ? prefixed[1] : "";
  if (!id && SAFE_REF.test(q)) {
    const direct = await deps.read(`${api}/${q}`);
    if (direct.status === 200) return { ok: true, body: direct.body };
    if (direct.status === 403) return { ok: false, error: `You don't have access to ${label}s.`, status: 403 };
  }
  if (!id) {
    const sr = await deps.read("/api/search", { q, limit: 8 });
    if (sr.status === 403) return { ok: false, error: `You don't have access to ${label}s.`, status: 403 };
    id = sr.status === 200 ? pickSearchHit(sr.body, kind, q) ?? "" : "";
    if (!id) return { ok: false, error: `No ${label} matches "${q}" — give its exact number.`, status: 404 };
  }
  if (!SAFE_REF.test(id)) return { ok: false, error: `That ${label} id cannot be read.`, status: 400 };
  const r = await deps.read(`${api}/${id}`);
  if (r.status === 200) return { ok: true, body: r.body };
  return { ok: false, error: r.status === 403 ? `You don't have access to ${label}s.` : r.status === 404 ? `${label[0].toUpperCase()}${label.slice(1)} not found.` : `The ${label} could not be opened just now. Try again.`, status: r.status };
}

/**
 * propose_mail_reply / propose_note / propose_po_approval: switches → the
 * ERP's own permission → read the record as the person → validate → store ONE
 * pending action. Nothing is written to the ERP here.
 */
export async function proposeWrite(deps: ActionDeps, kind: WriteKind, args: Obj): Promise<Outcome & { confirmationId?: string; summary?: string; warnings?: string[] }> {
  let target = `propose:${kind}`;
  const fail = (text: string, status: number): Outcome => ({ ok: false, text, status, target });
  const off = await kindAllowed(deps.db, kind);
  if (off) return fail(off, 403);
  const missing = await missingPermission(deps, kind);
  if (missing) return fail(`Not available to your role — your account does not have permission to ${permissionWords(missing)}. Ask a Super Admin for access.`, 403);

  let p: Proposal;
  if (kind === "mail_reply") {
    const tid = s(args.thread_id ?? args.threadId).trim();
    if (!SAFE_REF.test(tid)) return fail("Give the Mail Center thread id (thread_id — from daily_brief's mail list or the thread's link).", 400);
    const [th, mb] = await Promise.all([deps.read(`/api/mail-center/threads/${tid}`), deps.read("/api/mail-center/addresses")]);
    if (th.status === 403) return fail("You don't have access to Mail Center.", 403);
    if (th.status === 404) return fail("No such thread in your mailboxes.", 404);
    const view = th.status === 200 ? readThread(th.body) : null;
    if (!view) return fail("Mail Center could not be opened just now. Try again.", th.status >= 400 ? th.status : 502);
    p = buildMailReplyProposal(args, view, mb.status === 200 ? mb.body : []);
  } else if (kind === "po_note" || kind === "po_approval") {
    const f = await findRecord(deps, "purchase_order", s(args.number_or_id ?? args.po));
    if (!f.ok) return fail(f.error, f.status);
    const po = readPo(f.body);
    if (!po) return fail("That purchase order could not be read.", 502);
    p = kind === "po_note" ? buildPoNoteProposal(args, po) : buildPoApprovalProposal(po);
  } else {
    const f = await findRecord(deps, "service_case", s(args.number_or_id ?? args.case));
    if (!f.ok) return fail(f.error, f.status);
    const kase = readCase(f.body);
    if (!kase) return fail("That service case could not be read.", 502);
    p = buildCaseNoteProposal(args, kase);
  }
  if (!p.ok) return fail(p.error, p.status ?? 400);
  target = p.target;
  // A mail reply is not tried: sending is all its route does.
  if (deps.tryOut && kind !== "mail_reply") {
    const req = await requestFor(deps, kind, p.payload);
    const no = req.ok ? await wouldBeRefused(deps, req) : null;
    if (no) return fail(no.text, no.status);
  }
  const pend = await createPendingAction(deps.db, { tokenId: deps.tokenId, userId: deps.userId, kind, payload: p.payload, summary: p.summary }, deps.now?.());
  return { ok: true, text: "", status: 200, target, confirmationId: pend.id, summary: p.summary, warnings: p.warnings };
}

/**
 * The request a confirmed action makes. Notes are appended to what is stored
 * NOW (a fresh read as the person), so a note never overwrites another one
 * added after the proposal; the PO note then carries that read's updatedAt, so
 * an edit landing in between is refused (409) rather than overwritten. A PO
 * approval carries the updatedAt the person SAW, so a PO changed since the
 * proposal is not approved.
 */
async function requestFor(deps: ActionDeps, kind: ActionKind, payload: unknown): Promise<{ ok: true; method: string; path: string; body: unknown } | { ok: false; status: number; text: string }> {
  const p = obj(payload);
  const ref = s(p.ref);
  const route = allowlistedAction(kind, ref);
  if (!route) return { ok: false, status: 400, text: "That action is not allowed." };
  const now = deps.now?.() ?? Date.now();
  if (kind === "meeting" || kind === "email") return { ok: true, ...route, body: payload };
  if (kind === "mail_reply") return { ok: true, ...route, body: obj(p.body) };
  if (kind === "po_approval") return { ok: true, ...route, body: { status: "CONFIRMED", ...(s(p.expectedUpdatedAt) ? { expectedUpdatedAt: s(p.expectedUpdatedAt) } : {}) } };
  const api = kind === "po_note" ? "/api/purchase-orders" : "/api/service-cases";
  const cur = await deps.read(`${api}/${ref}`);
  if (cur.status !== 200) return { ok: false, status: cur.status, text: "Not saved — the record could not be checked just now. Try again." };
  const today = myToday(now);
  if (kind === "po_note") {
    const po = readPo(cur.body);
    if (!po) return { ok: false, status: 502, text: "Not saved — the purchase order could not be read now." };
    const notes = appendPoNote(po.notes, poNoteLine(s(p.text), deps.userName, today));
    return { ok: true, ...route, body: { notes, ...(po.updatedAt ? { expectedUpdatedAt: po.updatedAt } : {}) } };
  }
  const kase = readCase(cur.body);
  if (!kase) return { ok: false, status: 502, text: "Not saved — the service case could not be read now." };
  return { ok: true, ...route, body: { actionLog: [...kase.actionLog, caseLogEntry(s(p.text), deps.userName, today, new Date(now).toISOString(), rand6())] } };
}

/** What Hookka would answer after Approve, when that is a refusal. A trial that fails never stops a proposal. */
async function wouldBeRefused(deps: ActionDeps, req: { method: string; path: string; body: unknown; upload?: unknown }): Promise<{ text: string; status: number; said: string } | null> {
  const no = refusalOf(await deps.tryOut?.(req).catch(() => null));
  return no && { ...no, text: `Hookka would refuse this change: ${plainText(no.said).replace(/[.!]$/, "")}.` };
}

/** Where the person approves a high-risk AI change in Hookka (AiConnectorApprovals.tsx, id="ai-approvals"). */
export const APPROVALS_PATH = "/settings/ai-connector#ai-approvals";

/**
 * confirm_action's answer once a high-risk change waits for the person's own
 * Approve (owner 2026-12-16): the direct link and one plain sentence the AI
 * passes on, so the person does not have to find the list in Settings.
 */
export function awaitingApprovalText(title: string | undefined, origin?: string): string {
  const link = `${(origin ?? "").replace(/\/+$/, "")}${APPROVALS_PATH}`;
  return (
    `HIGH-RISK — not done yet. ${plainText(title ?? "")}\n` +
    `Tell the person, word for word: "Open this link and press Approve; nothing changes until you do. ${link}"\n` +
    `It waits for the person's own Approve in Hookka (Settings → AI Connector → "AI changes waiting for your approval"); they can also Reject it there. ` +
    `You cannot approve it, and nothing more needs to be called. It waits ${APPROVAL_WAIT}.`
  );
}

/** Raises the notice for an unusual day of actions (one per BULK_ROWS_PER_ACTION rows of a bulk change). Never refuses. */
async function noteActionUse(deps: { db: D1Database; userId: string; now?: () => number }, id: string): Promise<void> {
  try {
    const used = await confirmedSince(deps.db, deps.userId, myDayStartIso(deps.now?.()));
    const total = used + (await actionWeight(deps.db, id, deps.userId));
    await tellUnusualUse(deps.db, deps.userId, "actions", total, new Date(deps.now?.() ?? Date.now()));
  } catch (e) {
    console.warn("[mcp] action count failed:", e instanceof Error ? e.message : String(e));
  }
}

/**
 * confirm_action, for every kind: the main switch → the
 * action's own switch (peeked, so a switched-off action is refused without
 * using it up) → single-use claim → the body fence → ONE write as the person.
 */
export async function confirmPending(deps: ActionDeps, raw: string): Promise<Outcome> {
  const cid = raw.trim();
  let target = `confirm:${cid}`;
  const fail = (text: string, status: number): Outcome => ({ ok: false, text, status, target });
  if (!/^mcpa_[a-f0-9]{24}$/.test(cid)) return fail("Give the confirmationId from the propose_… tool.", 400);
  // The main switch only here; each kind's own switch (incl. "Meetings & email") is checked on the peek below.
  const mainOff = await kindAllowed(deps.db, "change");
  if (mainOff) return fail(mainOff, 403);
  await noteActionUse(deps, cid);
  const peek = await peekPendingKind(deps.db, cid, deps.tokenId, deps.userId, deps.now?.());
  if (peek) {
    const off = await kindAllowed(deps.db, peek);
    if (off) return fail(off, 403);
  }
  if (peek === "change") {
    const pend = await peekPendingAction(deps.db, cid, deps.tokenId, deps.userId, deps.now?.());
    const cp = obj(pend?.payload) as unknown as ChangePayload;
    // A bulk change: each row's own module switch (the whole waits for the in-app Approve).
    for (const g of cp.bulkRows ? bulkGateRows(cp) : [{ module: s(cp.module), tier: (cp.tier ?? "normal") as ChangePayload["tier"] }]) {
      const off = await moduleAllowed(deps.db, g.module, g.tier);
      if (off) return fail(off, 403);
    }
    if (cp.tier === "high") {
      // HIGH-RISK: the yes in chat is not enough — the person approves it in Hookka itself.
      if (pend?.awaiting || (await markAwaitingApproval(deps.db, cid, deps.tokenId, deps.userId, deps.now?.()))) {
        return {
          ok: true,
          status: 202,
          target: `await-approval:${cid}`,
          text: awaitingApprovalText(cp.title, deps.appOrigin ?? deps.origin),
        };
      }
      return fail("That confirmation is unknown, already used, cancelled, expired (10 minutes) or not yours. Propose it again.", 404);
    }
  }
  const act = await consumePendingAction(deps.db, cid, deps.tokenId, deps.userId, deps.now?.());
  if (!act) return fail("That confirmation is unknown, already used, cancelled, expired (10 minutes) or not yours. Propose it again.", 404);
  if (act.kind === "change") {
    const cp = obj(act.payload) as unknown as ChangePayload;
    target = `change:${s(cp.name)} ${(cp.requests ?? []).map((r) => `${r.method} ${shownPath(r.path)}`).join(", ").slice(0, 160)}`;
    const o = await runChange(
      { db: deps.db, read: deps.read, write: deps.write, can: deps.can, role: deps.role ?? "", audit: deps.auditEntry ?? (async () => undefined) },
      cid,
      cp,
    );
    await finishPendingAction(deps.db, cid, o.status, o.text);
    // Activity › AI changes, with what Undo would put back (lib/mcp-undo.ts).
    if (o.ok) await recordAiChange(deps, cid, cp);
    return { ok: o.ok, text: o.text, status: o.status, target };
  }
  const p = obj(act.payload);
  target = act.kind === "meeting" || act.kind === "email" ? actionTarget(act.kind, act.payload) : `${act.kind}: ${s(p.ref)}`;
  let out: Reply;
  const req = await requestFor(deps, act.kind, act.payload);
  if (!req.ok) {
    await finishPendingAction(deps.db, cid, req.status, req.text);
    return { ok: false, text: req.text, status: req.status, target };
  }
  if (!actionBodyAllowed(act.kind, req.body)) {
    await finishPendingAction(deps.db, cid, 400, "blocked by the write fence");
    return { ok: false, text: "Not done — the AI connector is not allowed to make this change.", status: 400, target };
  }
  try {
    out = await deps.write(cid, { method: req.method, path: req.path, body: req.body });
  } catch (e) {
    out = { status: 502, body: { error: e instanceof Error ? e.message : String(e) } };
  }
  const d = describeWriteOutcome(act.kind, out.status, out.body);
  await finishPendingAction(deps.db, cid, out.status, d.text);
  if (d.ok && act.kind === "case_note" && deps.audit) {
    // PUT /api/service-cases/:id writes no audit row of its own (the PO PUT and
    // the Mail Center reply do) — record this one in the ERP's audit trail.
    await deps.audit("case_note", s(p.ref), { actionLogAdded: s(p.text).slice(0, 200), via: "ai-connector" }).catch(() => undefined);
  }
  return { ok: d.ok, text: d.text, status: out.status, target };
}

/**
 * The person's Approve in Hookka for a HIGH-RISK change their AI app prepared
 * (routes/mcp-admin.ts, their normal ERP session — never an AI token): the main
 * switch → the module + high switches again → the daily cap → single-use claim
 * (theirs, still waiting, not expired) → the same runChange as confirm_action:
 * the record unchanged since the proposal, the fence, the route's own
 * permission check, one audit row per document via the AI connector.
 */
export async function approveInApp(deps: Omit<ActionDeps, "tokenId">, id: string): Promise<Outcome> {
  const target = `approve-in-app:${id}`;
  const fail = (text: string, status: number): Outcome => ({ ok: false, text, status, target });
  if (!/^mcpa_[a-f0-9]{24}$/.test(id)) return fail("Unknown approval.", 400);
  const mainOff = await kindAllowed(deps.db, "change");
  if (mainOff) return fail(mainOff, 403);
  await noteActionUse(deps, id);
  const act = await claimApproval(deps.db, id, deps.userId, deps.now?.());
  if (!act) return fail(await approvalRefusal(deps.db, id, deps.userId, deps.now?.()), 404);
  const cp = obj(act.payload) as unknown as ChangePayload;
  // An undo needs the switches the original change needed (gateTier); anything else its own tier.
  // A bulk change: each row checks its own module switch when it runs (runChange → switchTierOf).
  const off = cp.bulkRows ? null : await moduleAllowed(deps.db, s(cp.module), cp.tier || cp.gateTier ? switchTierOf(cp) : "high");
  if (off) {
    await finishPendingAction(deps.db, id, 403, off);
    return fail(off, 403);
  }
  const cdeps = { db: deps.db, read: deps.read, write: deps.write, can: deps.can, role: deps.role ?? "", audit: deps.auditEntry ?? (async () => undefined) };
  if (cp.bulkRows) {
    // Every row on its own: stale check, write, audit, result; each row that ran can be undone on its own.
    return runBulkPart(deps, id, cp, target);
  }
  const o = await runChange(cdeps, id, cp);
  if (o.waits && (await releaseApproval(deps.db, id, deps.userId).catch(() => false))) {
    return { ok: false, text: `${o.text} Approve that step first. This one still waits here.`, status: o.status, target: `${target} ${s(cp.name)}`, waits: true };
  }
  await finishPendingAction(deps.db, id, o.status, o.text);
  if (o.ok) await recordAiChange(deps, id, cp);
  return { ok: o.ok, text: o.text, status: o.status, target: `${target} ${s(cp.name)}` };
}

/** Run a claimed bulk change (or its next part); closed only when every row is accounted for. */
async function runBulkPart(deps: Omit<ActionDeps, "tokenId">, id: string, cp: ChangePayload, target: string): Promise<Outcome> {
  const cdeps = { db: deps.db, read: deps.read, write: deps.write, can: deps.can, role: deps.role ?? "", audit: deps.auditEntry ?? (async () => undefined) };
  const b = await runBulkChange({ ...cdeps, userId: deps.userId, now: deps.now }, id, cp, (rowCid, row) => recordAiChange(deps, rowCid, row), deps.sliceMs);
  if (!b.more) await finishPendingAction(deps.db, id, b.status, b.text);
  return { ok: b.ok, text: b.text, status: b.status, target: `${target} ${s(cp.name)}`, ...(b.more ? { more: true } : {}) };
}

/**
 * The next part of a bulk change its owner already approved, or the rest of one
 * that stopped part way (owner 2026-12-22). No second claim and no second count
 * against the daily cap: it is the same change. A row that started is never run
 * again (its mark in mcp_bulk_row_results), so pressing it twice is safe; every
 * row is still read again, checked and audited as it runs.
 */
export async function continueBulk(deps: Omit<ActionDeps, "tokenId">, id: string): Promise<Outcome> {
  const target = `continue:${id}`;
  const fail = (text: string, status: number): Outcome => ({ ok: false, text, status, target });
  if (!/^mcpa_[a-f0-9]{24}$/.test(id)) return fail("Unknown approval.", 400);
  const mainOff = await kindAllowed(deps.db, "change");
  if (mainOff) return fail(mainOff, 403);
  const row = await deps.db.prepare("SELECT user_id, payload_json, used_at, result_status FROM mcp_pending_actions WHERE id = ?").bind(id).first<Obj>();
  if (!row || s(row.user_id ?? row.userId) !== deps.userId) return fail("Unknown approval.", 404);
  if (!s(row.used_at ?? row.usedAt)) return fail("This change is not approved yet.", 409);
  if ((row.result_status ?? row.resultStatus ?? null) !== null) return fail("This change has already finished.", 409);
  let cp: ChangePayload;
  try {
    cp = JSON.parse(s(row.payload_json ?? row.payloadJson) || "{}") as ChangePayload;
  } catch {
    return fail("This change can no longer be read. Ask the AI to prepare it again.", 409);
  }
  if (!cp.bulkRows?.length) return fail("Only a bulk change can be continued.", 409);
  return runBulkPart(deps, id, cp, target);
}

export type BulkRowResult = { id: string; ok: boolean; status: number; message: string; more?: boolean; waits?: true };

/**
 * "Approve all" / "Reject all" (owner 2026-12-16): only the caller's own rows
 * that still wait (approvalsFor reads user_id = the caller); any other id is
 * refused. Each row goes through the single-row path — approveInApp (claim,
 * stale re-read, run, audit) or rejectApproval — one after another; a row that
 * fails does not stop the rest. The route refuses AI tokens before this.
 */
export async function bulkDecide(
  deps: Omit<ActionDeps, "tokenId">,
  action: "approve" | "reject",
  ids: string[],
  approve: (id: string) => Promise<Outcome> = (id) => approveInApp(deps, id),
): Promise<BulkRowResult[]> {
  const now = deps.now?.() ?? Date.now();
  const mine = new Set((await approvalsFor(deps.db, deps.userId, now)).filter((r) => isWaitingApproval(r, now)).map((r) => r.id));
  const out: BulkRowResult[] = [];
  for (const id of [...new Set(ids)]) {
    if (!mine.has(id)) {
      out.push({ id, ok: false, status: 404, message: "Not one of your changes waiting for approval." });
      continue;
    }
    if (action === "reject") {
      const ok = await rejectApproval(deps.db, id, deps.userId);
      out.push({ id, ok, status: ok ? 200 : 404, message: ok ? "Rejected. Nothing was changed." : "This change is no longer waiting." });
      continue;
    }
    const o = await approve(id);
    out.push({ id, ok: o.ok, status: o.status, message: o.text.split("\n")[0].slice(0, 300), ...(o.more ? { more: true } : {}), ...(o.waits ? { waits: true as const } : {}) });
  }
  return out;
}

// ── round 5: propose_change + the named change tools (lib/mcp-change*.ts) ──


/**
 * propose_change / propose_<named>: main switch → build (reads as the person)
 * → module switch for its tier → the person's permission for every call →
 * the value of every field NOW → ONE pending action. Nothing is written.
 */
export async function proposeChange(deps: ActionDeps, tool: string, args: Obj): Promise<Outcome & { ai?: Obj; confirmationId?: string; summary?: string; warnings?: string[]; tier?: string }> {
  let target = `propose:${tool}`;
  const fail = (text: string, status: number): Outcome => ({ ok: false, text, status, target });
  // The person reads plain words; the AI also gets what was said in its own field codes, to try again with.
  const refused = (raw: string, status: number, ai?: Obj): Outcome & { ai?: Obj } => {
    const text = plainText(raw);
    const detail = ai ?? (text === raw ? undefined : { detail: raw });
    return { ...fail(text, status), ...(detail ? { ai: detail } : {}) };
  };
  const main = await kindAllowed(deps.db, "change");
  if (main) return fail(main, 403);
  const cd = { db: deps.db, read: deps.read, write: deps.write, can: deps.can, role: deps.role ?? "", audit: deps.auditEntry ?? (async () => undefined), userName: deps.userName };
  const build = tool === "propose_change" ? buildGenericChange : tool === BULK_TOOL ? buildBulkChange : WRAPPERS[tool];
  if (!build) return fail(`Unknown tool ${tool}.`, 400);
  const b = await build(cd, args);
  if (!b.ok) return refused(b.error, b.status, "ai" in b ? (b.ai as Obj | undefined) : undefined);
  const p = b.payload;
  // A named tool's body is built by the server from checked arguments, so its keys pass the fence;
  // a body that came from the AI (approve / reject by path) never widens it (review 2026-12-15).
  if (tool !== "propose_change" && !p.aiBody) for (const r of p.requests) r.extraKeys = [...new Set([...(r.extraKeys ?? []), ...Object.keys(obj(r.body))])];
  target = `propose:${p.name} ${p.requests.map((r) => `${r.method} ${shownPath(r.path)}`).join(", ").slice(0, 160)}`;
  // Every pre-check, shared with the in-app re-propose of an interrupted bulk (lib/mcp-propose-checks.ts).
  const pre = await checkProposal(cd, p, tool);
  if (!pre.ok) return refused(pre.text, pre.status);
  // The first request only: what a later one finds depends on what the first one saves.
  const no = p.requests.length ? await wouldBeRefused(deps, p.requests[0]) : null;
  if (no) return refused(`${p.bulkRows ? "Row 1: " : ""}${no.text}`, no.status, { hookkaAnswered: no.said, next: "Correct it, or ask the person, then propose again." });
  const summary = p.bulkRows ? bulkSummary(p, changeLines(p), b.warnings) : changeSummary(p, b.warnings);
  const pend = await createPendingAction(deps.db, { tokenId: deps.tokenId, userId: deps.userId, kind: "change", payload: p, summary, weight: p.bulkRows ? bulkWeight(p.bulkRows.length) : 1 }, deps.now?.());
  return { ok: true, text: "", status: 200, target, confirmationId: pend.id, summary, warnings: b.warnings, tier: p.tier };
}
