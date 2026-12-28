// ---------------------------------------------------------------------------
// /api/mcp-admin — Settings › AI Connector (docs/plans/mcp-connector.md).
//
// Staff (any login): /me — am I allowed, my connected apps, what the AI looked
// up for me; Request access; Disconnect my own app.
// Super Admin only (owner 2026-11-25 「谁有approval」 → only the owner for now):
// overview, approve / reject requests, give / remove access, disconnect anyone,
// the question log, and the "Allow AI actions (meetings, email)" switch
// (owner 2026-11-26, default OFF — lib/mcp-actions.ts).
// ---------------------------------------------------------------------------
import { type UploadSpec, uploadBody, uploadRequestError } from "../lib/mcp-attachments";
import { userAdminBeforeRead, pickSafeFields } from "../lib/mcp-access";
import { NO_GUIDE_NOTE } from "../lib/mcp-howto";
import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "../worker";
import { requireSuperAdmin } from "../lib/rbac";
import { buildAuditStatement, emitAudit } from "../lib/audit";
import { DEFAULT_ORG_ID } from "../lib/tenant";
import { freshReads } from "../lib/db-reads";
import { decideRequests, disconnectApps, idList, removeAccess, type AuditStatement } from "../lib/mcp-people-lists";
import { ensureNotificationsUserColumn } from "./it-support";
import { appLabel, ensureMcpTables, hasMcpAccess, listWrongAnswers, issueTokens, randomToken, revokeToken, revokeUserTokens } from "../lib/mcp-store";
import { listAiChanges, proposeUndo } from "../lib/mcp-undo";
import { canRetry, retryChange } from "../lib/mcp-retry";
import { BULK_CLOSED_STATUS, BULK_SLICE_MS, bulkProgress, bulkResultsFor, bulkRunState, reproposeRemaining, type BulkChangeRowResult } from "../lib/mcp-bulk";
import { analyseToolText, leakCheckTargets, LEAK_CHECK_TOOLS, type LeakRow } from "../lib/mcp-leak-check";
import { mcpAppFetch, mcpAppRoutes, runToolAs } from "./mcp";
import { hasPermission } from "../lib/rbac";
import { approvalsFor, rejectApproval, waitingApprovalCount } from "../lib/mcp-actions";
import { applySwitchList, presetSwitches, readPlan, validateSwitchList, type Preset, type SwitchSet } from "../lib/mcp-switch-plan";
import { approveInApp, bulkDecide, continueBulk } from "../lib/mcp-write-actions";
import { viewForDelegate, decideAsDelegate, decisionsForOwner, delegatedWaiting, delegatedWaitingCount, activeDelegationOf, delegationsToMe, startDelegation, stopDelegation, type AuditFn } from "../lib/mcp-delegation";
import type { ApprovalRow } from "../lib/mcp-actions";
import { cardsDoneSince, everyoneApprovals, moduleOfSummary, stopOthers } from "../lib/mcp-approval-oversight";
import { armApprovedWrite, MCP_APPROVED_HEADER } from "../lib/mcp-inner";
import { plainText, valueWords } from "../lib/mcp-words";
import { changeLines, changePairs, modulesYouCanChange, type ChangePayload } from "../lib/mcp-change";
import { plainJobCard } from "../lib/mcp-job-card-plain";
import { actionsEnabled, setActionsEnabled, setWriteActionSwitch, WRITE_ACTIONS, writeActionSwitches, type WriteAction } from "../lib/mcp-actions";
import { catalogModules, moduleSwitches, setModuleSwitch } from "../lib/mcp-change";
import { latestReport, reportFor } from "../lib/mcp-weekly-report";
import { LEAK_CHECK_CLIENT_ID, latencyByTool, RATE_PER_MINUTE } from "../lib/mcp-limits";

const LIMITS = { perMinute: RATE_PER_MINUTE };

const app = new Hono<Env>();

const uid = (c: Context<Env>): string => String((c as unknown as { get: (k: string) => unknown }).get("userId") ?? "");
const role = (c: Context<Env>): string => String((c as unknown as { get: (k: string) => unknown }).get("userRole") ?? "").toUpperCase();
const s = (r: Record<string, unknown>, ...k: string[]): string => {
  // Empty strings fall through too: a blank display name should show the email, not nothing.
  for (const key of k) if (r[key] !== undefined && r[key] !== null && r[key] !== "") return String(r[key]);
  return "";
};
const n = (r: Record<string, unknown>, ...k: string[]): number => Number(s(r, ...k)) || 0;

function callRow(r: Record<string, unknown>) {
  return {
    at: s(r, "created_at", "createdAt"),
    userId: s(r, "user_id", "userId"),
    name: s(r, "display_name", "displayName", "displayname", "email"),
    app: appLabel(s(r, "client_name", "clientName")),
    tool: s(r, "tool"),
    target: s(r, "target"),
    ok: n(r, "ok") === 1,
    status: n(r, "status"),
    note: s(r, "note"),
  };
}

function tokenRow(r: Record<string, unknown>) {
  return {
    tokenId: s(r, "id"),
    userId: s(r, "user_id", "userId"),
    name: s(r, "display_name", "displayName", "displayname", "email"),
    role: s(r, "role"),
    app: appLabel(s(r, "client_name", "clientName")),
    connectedAt: s(r, "created_at", "createdAt"),
    lastUsedAt: s(r, "last_used_at", "lastUsedAt") || null,
  };
}

// ── staff ───────────────────────────────────────────────────────────────────

app.get("/me", async (c) => {
  const db = c.var.DB;
  await ensureMcpTables(db);
  const me = uid(c);
  const allowed = await hasMcpAccess(db, me, role(c));
  const toks = await freshReads(db)
    .prepare(
      `SELECT t.id, t.user_id, t.created_at, t.last_used_at, cl.client_name
         FROM mcp_tokens t LEFT JOIN mcp_oauth_clients cl ON cl.client_id = t.client_id
        WHERE t.user_id = ? AND t.revoked_at IS NULL AND t.refresh_expires_at > ?
        ORDER BY t.created_at DESC`,
    )
    .bind(me, new Date().toISOString())
    .all<Record<string, unknown>>();
  const calls = await db
    .prepare(
      `SELECT k.*, cl.client_name FROM mcp_calls k LEFT JOIN mcp_oauth_clients cl ON cl.client_id = k.client_id
        WHERE k.user_id = ? ORDER BY k.created_at DESC LIMIT 50`,
    )
    .bind(me)
    .all<Record<string, unknown>>();
  const pending = await db
    .prepare("SELECT id, created_at FROM mcp_access_requests WHERE user_id = ? AND status = 'PENDING' ORDER BY created_at DESC LIMIT 1")
    .bind(me)
    .first<Record<string, unknown>>();
  return c.json({
    success: true,
    data: {
      allowed,
      isSuperAdmin: role(c) === "SUPER_ADMIN",
      actionsEnabled: await actionsEnabled(db),
      writeActions: await writeActionSwitches(db),
      changeModules: catalogModules().map((m) => ({ ...m })),
      moduleSwitches: await moduleSwitches(db),
      // The header chip for staff (owner 2026-12-16): the modules switched on that this person may change.
      myChangeModules: await modulesYouCanChange({ can: (r, a) => hasPermission(c, r, a), role: role(c) }, await moduleSwitches(db)),
      limits: LIMITS,
      connectorUrl: `${new URL(c.req.url).origin}/api/mcp`,
      connections: (toks.results ?? []).map(tokenRow),
      calls: (calls.results ?? []).map(callRow),
      pendingRequestAt: pending ? s(pending, "created_at", "createdAt") : null,
    },
  });
});

app.post("/me/request", async (c) => {
  const db = c.var.DB;
  await ensureMcpTables(db);
  const me = uid(c);
  if (await hasMcpAccess(db, me, role(c))) return c.json({ success: true, data: { already: true } });
  const body = (await c.req.json().catch(() => ({}))) as { reason?: unknown };
  const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 300) : "";
  const open = await db.prepare("SELECT id FROM mcp_access_requests WHERE user_id = ? AND status = 'PENDING'").bind(me).first();
  if (open) return c.json({ success: true, data: { pending: true } });
  const id = `mcpr_${randomToken(12)}`;
  const now = new Date().toISOString();
  await db
    .prepare("INSERT INTO mcp_access_requests (id, user_id, reason, status, created_at) VALUES (?, ?, ?, 'PENDING', ?)")
    .bind(id, me, reason, now)
    .run();
  // Bell for every Super Admin (the approvers).
  try {
    await ensureNotificationsUserColumn(db);
    const who = await db.prepare("SELECT displayName, email, orgId FROM users WHERE id = ?").bind(me).first<Record<string, unknown>>();
    const name = who ? s(who, "display_name", "displayName", "displayname", "email") : me;
    const admins = await db.prepare("SELECT id, orgId FROM users WHERE role = 'SUPER_ADMIN' AND isActive = 1").all<Record<string, unknown>>();
    const stmts = (admins.results ?? []).map((a) =>
      db
        .prepare(
          `INSERT INTO notifications (id, type, title, message, severity, is_read, link, created_at, org_id, user_id)
           VALUES (?, 'SYSTEM', ?, ?, 'INFO', 0, '/settings/ai-connector', ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
        )
        .bind(`${id}-${s(a, "id")}`, `AI Connector request: ${name}`, reason || "Asked to use Claude / ChatGPT with Hookka ERP", now, s(a, "orgId", "orgid") || DEFAULT_ORG_ID, s(a, "id")),
    );
    if (stmts.length) await db.batch(stmts);
  } catch (e) {
    console.warn("[mcp-admin] request notification failed:", e instanceof Error ? e.message : String(e));
  }
  await emitAudit(c, { resource: "ai-connector", resourceId: id, action: "create", after: { request: me, reason } });
  return c.json({ success: true, data: { pending: true } });
});

const auditStatement = (c: Context<Env>): AuditStatement => (e) => buildAuditStatement(c, e);

/** Several apps at once: all or none, one audit entry each (lib/mcp-people-lists.ts). */
async function disconnectList(c: Context<Env>, tokenIds: unknown, owner?: string): Promise<Response> {
  const list = idList(tokenIds, "app");
  const r = list.ok ? await disconnectApps(c.var.DB, list.ids, auditStatement(c), owner) : list;
  return r.ok ? c.json({ success: true, data: { revoked: r.revoked } }) : c.json({ success: false, error: r.error }, r.status);
}

app.post("/me/revoke", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { tokenId?: unknown; tokenIds?: unknown };
  if (body.tokenIds !== undefined) return disconnectList(c, body.tokenIds, uid(c));
  const tokenId = typeof body.tokenId === "string" ? body.tokenId : "";
  if (!tokenId) return c.json({ success: false, error: "tokenId required" }, 400);
  const nRevoked = await revokeToken(c.var.DB, tokenId, uid(c));
  if (nRevoked) await emitAudit(c, { resource: "ai-connector", resourceId: tokenId, action: "delete", after: { disconnectedBy: "self" } });
  return c.json({ success: true, data: { revoked: nRevoked } });
});

// ── AI changes waiting for MY approval (owner 2026-12-15) ───────────────────
// A HIGH-RISK change an AI app prepared and the person said yes to in chat
// waits here for their own Approve, in their normal Hookka session. An AI
// connector token can never reach these (auth-middleware lets an hkmcp_ token
// make only armed catalog writes, and /api/mcp-admin is never in the catalog);
// the handlers refuse one again anyway.

const viaAiToken = (c: Context<Env>): boolean => !!(c as unknown as { get: (k: string) => unknown }).get("mcpTokenId");

/** The person's own request headers, so the change runs exactly as if they made it in the ERP (session, CSRF). */
function asMeHeaders(c: Context<Env>): Record<string, string> {
  const h: Record<string, string> = { accept: "application/json", "content-type": "application/json" };
  for (const k of ["cookie", "authorization", "x-csrf-token"]) {
    const v = c.req.header(k);
    if (v) h[k] = v;
  }
  return h;
}

async function asMe(c: Context<Env>, method: string, path: string, body?: unknown, query?: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
  let ctx: unknown;
  try {
    ctx = c.executionCtx;
  } catch {
    ctx = undefined;
  }
  const headers = asMeHeaders(c);
  // A write: armed for this user + method + path, so the ERP logs it as approved from the AI connector.
  if (method !== "GET") headers[MCP_APPROVED_HEADER] = armApprovedWrite(uid(c), method, path);
  const qs = query && Object.keys(query).length ? `?${new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString()}` : "";
  const res = await mcpAppFetch(
    new Request(new URL(c.req.url).origin + path + qs, { method, headers, body: body === undefined || body === null || method === "GET" ? undefined : JSON.stringify(body) }),
    c.env,
    ctx,
  );
  return { status: res.status, body: await res.json().catch(() => null) };
}

/**
 * An approved attachment (lib/mcp-attachments.ts): the file goes to the record's own upload route, in the
 * person's session, exactly as the ERP screen sends it (JSON data URL for a POD photo, multipart otherwise).
 * The write fence checked the route shape and the file before this is called (runChange).
 */
async function asMeUpload(c: Context<Env>, method: string, path: string, upload: UploadSpec): Promise<{ status: number; body: unknown }> {
  if (uploadRequestError(method, path, upload)) return { status: 400, body: { success: false, error: "attachment refused" } };
  const built = uploadBody(upload);
  if (built.json !== undefined) return asMe(c, method, path, built.json);
  let ctx: unknown;
  try {
    ctx = c.executionCtx;
  } catch {
    ctx = undefined;
  }
  const headers = asMeHeaders(c);
  delete headers["content-type"]; // the multipart boundary is set from the form
  headers[MCP_APPROVED_HEADER] = armApprovedWrite(uid(c), method, path);
  const res = await mcpAppFetch(new Request(new URL(c.req.url).origin + path, { method, headers, body: built.form }), c.env, ctx);
  return { status: res.status, body: await res.json().catch(() => null) };
}

// The top-bar badge "N AI changes waiting for your approval" (owner 2026-12-16):
// only the number, polled once a minute, for every signed-in person.
app.get("/me/approvals/count", async (c) => {
  if (viaAiToken(c)) return c.json({ success: false, error: "Only you can see this, in Hookka itself." }, 403);
  // Plus the changes of colleagues this person approves for while they are away (PR C, delegation).
  const forOthers = await delegatedWaitingCount(c.var.DB, uid(c)).catch(() => 0);
  return c.json({ success: true, data: { waiting: (await waitingApprovalCount(c.var.DB, uid(c))) + forOthers, forOthers } });
});

app.get("/me/approvals", async (c) => {
  if (viaAiToken(c)) return c.json({ success: false, error: "Only you can see this, in Hookka itself." }, 403);
  const now = Date.now();
  const rows = await approvalsFor(c.var.DB, uid(c), now);
  // "Requested by" on every row (owner 2026-12-17): whose AI connection asked for it — the Hookka
  // account that was signed in when the AI app was connected, not the AI app's own account.
  const me = { id: uid(c), name: await userName(c, uid(c)), login: await userLogin(c, uid(c)) };
  const data: Record<string, unknown>[] = rows.map((r) => ({ ...approvalView(r, now, role(c) === "SUPER_ADMIN"), requestedBy: me }));
  // Colleagues' waiting changes this person approves for while they are away (PR C): marked "for <owner>".
  const forOthers = await delegatedWaiting({ db: c.var.DB, can: (r, a) => hasPermission(c, r, a), role: role(c), nameOf: (id) => userName(c, id) }, { userId: uid(c), viaAiToken: false });
  // What the delegate sees goes through THEIR access, never the owner's (review 2026-12-17).
  for (const d of forOthers) data.push({ ...(await viewForDelegate(approvalView(d.row, now), d.blocked, (r, a) => hasPermission(c, r, a))), forOwner: d.owner, delegationEndsAt: d.endsAt, requestedBy: { id: d.owner.id, name: d.owner.name, login: await userLogin(c, d.owner.id) } });
  // A bulk change (PR E): once approved, each row as it ran (the person's own). The payload is blanked once
  // finished, so the row table also says it was a bulk and how many rows it had.
  const usedAt = new Map(rows.filter((r) => r.usedAt).map((r) => [r.id, r.usedAt]));
  const results = await bulkResultsFor(c.var.DB, uid(c), [...usedAt.keys()]).catch(() => ({}) as Record<string, BulkChangeRowResult[]>);
  const out = data.map((d) => {
    const res = d.forOwner ? undefined : results[String(d.id)];
    if (!res && !(d.bulkRows && d.state !== "waiting")) return d;
    const list = res ?? [];
    const n = Number(d.bulkRows) || list[0]?.total || list.length;
    // No finish and no row activity for a few minutes: interrupted; its not-run rows may be proposed again.
    const state = d.state === "running" ? bulkRunState(usedAt.get(String(d.id)) ?? "", list, now) : d.state;
    const progress = bulkProgress(n, list);
    return { ...d, state, bulkRows: n, rowResults: list, bulkProgress: progress, reproposable: d.state === "running" && state === "interrupted" && progress.notRun.length > 0 };
  });
  const since = await cardsDoneSince(c.var.DB, rows.filter((r) => data.some((d) => d.id === r.id && d.state === "failed")).map((r) => ({ id: r.id, payload: (r.payload ?? {}) as Partial<ChangePayload> })));
  for (const d of out) if (since.has(String(d.id))) Object.assign(d, { doneSince: true, retryable: false });
  await nameCustomers(c, out);
  await nameProducts(c, out);
  return c.json({ success: true, data: { approvals: out } });
});

/** A decided row (payload blanked): its title is the summary's first line after the HIGH-RISK note. */
const summaryTitle = (t: string): string => t.split("\n").find((l) => l && !/^HIGH-RISK (bulk )?change/.test(l)) ?? "";

/** One row of the Approvals list (the person's own, or a colleague's they approve for). */
function approvalView(r: ApprovalRow, now: number, technical = false): Record<string, unknown> {
  const p = (r.payload ?? {}) as Partial<ChangePayload>;
  // A bulk change approved but with no result yet is still running, or stopped part way (PR E review): its rows show what ran.
  const state = r.cancelledAt
    ? "rejected"
    : r.usedAt
      ? r.resultStatus === null && Array.isArray(p.bulkRows)
        ? "running"
        : r.resultStatus === BULK_CLOSED_STATUS
          ? "interrupted"
          : r.resultStatus !== null && r.resultStatus >= 200 && r.resultStatus < 300
          ? "approved"
          : "failed"
      : Date.parse(r.expiresAt) <= now
        ? "expired"
        : "waiting";
  // A tool with a plain-language view (a job card backfill): one sentence, a before / after list and the
  // effects in plain words; no ids or field names, so "Exactly what runs" is not shown for it — except to a
  // Super Admin on their own row, under a collapsed "Technical details" (review 2026-12-17).
  const plain = plainJobCard(p);
  return {
    id: r.id,
    state,
    title: plain ? plain.sentence : plainText(typeof p.title === "string" ? p.title : summaryTitle(r.summary)),
    ...(plain && state === "waiting" ? { plain } : {}),
    // The full change, never shortened: the person approves exactly what runs (review 2026-12-15).
    lines: state === "waiting" && Array.isArray(p.docs) ? changeLines(p as ChangePayload, true) : [],
    // Before -> after from the before-read stored with the proposal (redesign 2026-12-16).
    pairs: state === "waiting" && Array.isArray(p.docs) ? changePairs(p as ChangePayload) : [],
    tier: p.tier === "high" ? "high" : "normal",
    module: typeof p.module === "string" ? p.module : moduleOfSummary(r.summary),
    notes: state === "waiting" && Array.isArray(p.notes) ? p.notes.map(plainText) : [],
    // Everything that is sent with the change, in words (nothing is left off what the person approves).
    sent: state === "waiting" && !plain && Array.isArray(p.requests) ? p.requests.map((q) => valueWords("", q.body ?? null, Object.assign({}, ...(p.docs ?? []).map((d) => d.names ?? {})))) : [],
    calls: state === "waiting" && !plain && Array.isArray(p.requests) ? p.requests.map((q) => `${q.method} ${q.path}`) : [],
    requests: state === "waiting" && technical && Array.isArray(p.requests) ? p.requests.map((q) => ({ method: q.method, path: q.path, body: q.body ?? null })) : [],
    summary: plain ? "" : r.summary,
    waitingSince: r.awaitingSince,
    expiresAt: r.expiresAt,
    result: state === "approved" || state === "failed" || state === "interrupted" ? r.resultNote : "",
    // A bulk change (PR E): how many rows; the result of each row is added for the person's own.
    bulkRows: Array.isArray(p.bulkRows) ? p.bulkRows.length : 0,
    // Expired or failed, body still kept: it can be sent again as a new change (lib/mcp-retry.ts).
    retryable: canRetry(state, r.resultStatus, r.resultNote, p),
  };
}

/** Show a customer's name where a change carries its internal id ("cust-1"): a person approves names, not ids. */
async function nameCustomers(c: Context<Env>, views: object[]): Promise<void> {
  type Pair = { before: string; after: string };
  const pairs = (views as { pairs?: Pair[] }[]).flatMap((v) => v.pairs ?? []);
  const all = [...new Set(pairs.flatMap((p) => [p.before, p.after]))];
  // Customers and workers (a job card's PIC) by name, never by their internal id.
  const ids = all.filter((x) => /^cust-[\w-]+$/.test(x)).slice(0, 500);
  const workerIds = all.filter((x) => /^worker-[\w-]+$/.test(x)).slice(0, 500);
  if (!ids.length && !workerIds.length) return;
  try {
    const q = async (table: string, list: string[]) =>
      list.length ? ((await c.var.DB.prepare(`SELECT id, name FROM ${table} WHERE id IN (${list.map(() => "?").join(",")})`).bind(...list).all<{ id: string; name: string | null }>()).results ?? []) : [];
    const names = new Map([...(await q("customers", ids)), ...(await q("workers", workerIds))].map((r) => [r.id, r.name ?? ""]));
    for (const p of pairs) {
      p.before = names.get(p.before) || p.before;
      p.after = names.get(p.after) || p.after;
    }
  } catch {
    /* the ids stay: readable names are a nicety, never a reason to fail the list */
  }
}

/**
 * A product or customer-product price row by its product code, not "prod-176" (owner 2026-12-22). The row results of a
 * bulk change name the same record, so they get the same words (the card matches them by it).
 */
async function nameProducts(c: Context<Env>, views: object[]): Promise<void> {
  type Named = { module?: string; pairs?: { doc: string }[]; rowResults?: { record: string }[] };
  const rows = (views as Named[]).filter((v) => v.module === "products" || v.module === "customer-products");
  const idsOf = (m: string) => [...new Set(rows.filter((v) => v.module === m).flatMap((v) => [...(v.pairs ?? []).map((p) => p.doc), ...(v.rowResults ?? []).map((x) => x.record)]))].filter((x) => /^[a-z]+-[\w-]+$/.test(x)).slice(0, 1000);
  const names = new Map<string, string>();
  const load = async (ids: string[], sql: string, label: (r: Record<string, unknown>) => string) => {
    if (!ids.length) return;
    try {
      const res = await c.var.DB.prepare(sql.replace("(?)", `(${ids.map(() => "?").join(",")})`)).bind(...ids).all<Record<string, unknown>>();
      for (const r of res.results ?? []) if (label(r)) names.set(s(r, "id"), label(r));
    } catch {
      /* the ids stay: readable names are a nicety, never a reason to fail the list */
    }
  };
  await load(idsOf("products"), "SELECT id, code FROM products WHERE id IN (?)", (r) => s(r, "code"));
  await load(
    idsOf("customer-products"),
    "SELECT cp.id AS id, p.code AS code, cu.name AS name FROM customer_products cp INNER JOIN products p ON p.id = cp.productId INNER JOIN customers cu ON cu.id = cp.customerId WHERE cp.id IN (?)",
    (r) => [s(r, "code"), s(r, "name")].filter(Boolean).join(" · "),
  );
  if (!names.size) return;
  for (const v of rows) {
    for (const p of v.pairs ?? []) p.doc = names.get(p.doc) ?? p.doc;
    for (const x of v.rowResults ?? []) x.record = names.get(x.record) ?? x.record;
  }
}

/** The sign-in of a user (their login email), shown as "Requested by: name (login)". */
async function userLogin(c: Context<Env>, id: string): Promise<string> {
  const u = await c.var.DB.prepare("SELECT email FROM users WHERE id = ?").bind(id).first<Record<string, unknown>>().catch(() => null);
  return u ? s(u, "email") : "";
}

async function userName(c: Context<Env>, id: string): Promise<string> {
  const u = await c.var.DB.prepare("SELECT displayName, email FROM users WHERE id = ?").bind(id).first<Record<string, unknown>>().catch(() => null);
  return u ? s(u, "display_name", "displayName", "displayname", "email") : "";
}

/** A GET as the signed-in person, with the same narrow user-admin before-reads as the connector (mcp-access.ts userAdminBeforeRead). */
function sessionRead(c: Context<Env>) {
  return async (path: string, query?: Record<string, unknown>) => {
    const userRead = userAdminBeforeRead(path);
    const r = await asMe(c, "GET", path, undefined, userRead ? undefined : query);
    return userRead && r.status === 200 ? { status: 200, body: pickSafeFields(r.body, userRead.fields) } : r;
  };
}

/**
 * The person's own Approve in Hookka, for one row: claim, the same stale re-read, run and audit (approveInApp).
 * `run` = continueBulk for the next part of a bulk already approved. A bulk runs in parts; a stand-in's runs
 * to the end (only the owner may continue it).
 */
async function approveOne(c: Context<Env>, id: string, forOwner?: string, run: typeof approveInApp = approveInApp) {
  const db = c.var.DB;
  const me = uid(c);
  const who = await db.prepare("SELECT displayName, email FROM users WHERE id = ?").bind(me).first<Record<string, unknown>>().catch(() => null);
  return run(
    {
      db,
      ...(forOwner ? {} : { sliceMs: BULK_SLICE_MS }),
      // A delegate's Approve claims the OWNER's row; reads, writes and permission checks stay the delegate's own (PR C).
      userId: forOwner ?? me,
      userName: who ? s(who, "display_name", "displayName", "displayname", "email") : me,
      read: sessionRead(c),
      write: (_actionId, req) => (req.upload ? asMeUpload(c, req.method, req.path, req.upload) : asMe(c, req.method, req.path, req.body)),
      can: (r, a) => hasPermission(c, r, a),
      role: role(c),
      auditEntry: async (e) => {
        await emitAudit(c, { resource: e.resource, resourceId: e.resourceId, action: e.action, before: e.before, after: { ...e.after, approvedInApp: true, ...(forOwner ? { approvedFor: forOwner, approvedBy: me } : {}) }, source: "ai-connector" });
      },
    },
    id,
  );
}

app.post("/me/approvals/:id/approve", async (c) => {
  if (viaAiToken(c)) return c.json({ success: false, error: "Only you can approve this, in Hookka itself." }, 403);
  const o = await approveOne(c, c.req.param("id"));
  if (o.status >= 500) console.error("[mcp-admin] in-app approval failed:", o.text.slice(0, 300));
  return o.ok ? c.json({ success: true, data: { message: o.text, more: !!o.more } }) : c.json({ success: false, error: o.text }, (o.status >= 400 && o.status < 600 ? o.status : 400) as 400);
});

// The next part of a bulk change the person already approved, or the rest of one that stopped part way
// (owner 2026-12-22). Owner only, never an AI token; a row that started is never run again.
app.post("/me/approvals/:id/continue", async (c) => {
  if (viaAiToken(c)) return c.json({ success: false, error: "Only you can do this, in Hookka itself." }, 403);
  const o = await approveOne(c, c.req.param("id"), undefined, continueBulk);
  if (o.status >= 500) console.error("[mcp-admin] continue bulk failed:", o.text.slice(0, 300));
  return o.ok ? c.json({ success: true, data: { message: o.text, more: !!o.more } }) : c.json({ success: false, error: o.text }, (o.status >= 400 && o.status < 600 ? o.status : 400) as 400);
});

// Retry an expired or failed change (owner 2026-12-22): a NEW change, read and checked again as the person,
// waiting for a new Approve. Nothing is written here.
app.post("/me/approvals/:id/retry", async (c) => {
  if (viaAiToken(c)) return c.json({ success: false, error: "Only you can do this, in Hookka itself." }, 403);
  const id = c.req.param("id");
  if (!/^mcpa_[a-f0-9]{24}$/.test(id)) return c.json({ success: false, error: "Unknown approval." }, 400);
  const o = await retryChange(
    { db: c.var.DB, userId: uid(c), read: sessionRead(c), write: async () => ({ status: 405, body: { error: "nothing is written here" } }), can: (r, a) => hasPermission(c, r, a), role: role(c), audit: async () => undefined },
    id,
  );
  if (!o.ok) return c.json({ success: false, error: o.text }, (o.status >= 400 && o.status < 600 ? o.status : 409) as 409);
  await emitAudit(c, { resource: "ai-connector", resourceId: `approval:${id}`, action: "retried", before: null, after: { newApproval: o.id }, source: "ai-connector" });
  return c.json({ success: true, data: { message: o.text, id: o.id } });
});

app.post("/me/approvals/:id/reject", async (c) => {
  if (viaAiToken(c)) return c.json({ success: false, error: "Only you can reject this, in Hookka itself." }, 403);
  const ok = await rejectApproval(c.var.DB, c.req.param("id"), uid(c));
  if (!ok) return c.json({ success: false, error: "This change is no longer waiting." }, 404);
  return c.json({ success: true, data: { message: "Rejected. Nothing was changed." } });
});

// "Propose the remaining rows again" for a bulk change that stopped part way (PR E review 2026-12-17):
// the owner only, never an AI token. A NEW proposal of the rows that did not run (never the uncertain
// ones), built and checked again as the person, waiting for a new Approve. Nothing runs here.
app.post("/me/approvals/:id/repropose-remaining", async (c) => {
  if (viaAiToken(c)) return c.json({ success: false, error: "Only you can do this, in Hookka itself." }, 403);
  const id = c.req.param("id");
  if (!/^mcpa_[a-f0-9]{24}$/.test(id)) return c.json({ success: false, error: "Unknown approval." }, 400);
  const o = await reproposeRemaining(
    { db: c.var.DB, userId: uid(c), read: sessionRead(c), write: async () => ({ status: 405, body: { error: "nothing is written here" } }), can: (r, a) => hasPermission(c, r, a), role: role(c), audit: async () => undefined },
    id,
  );
  if (!o.ok) return c.json({ success: false, error: o.text }, (o.status >= 400 && o.status < 600 ? o.status : 409) as 409);
  await emitAudit(c, { resource: "ai-connector", resourceId: `approval:${id}`, action: "bulk-reproposed", before: null, after: { newApproval: o.id, rows: o.rows }, source: "ai-connector" });
  return c.json({ success: true, data: { message: o.text, id: o.id } });
});

/**
 * Activity › Wrong answers (redesign 2026-12-16): report_wrong_answer rows.
 * Staff see only their own; a Super Admin sees everyone's. Never an AI token.
 */
app.get("/me/wrong-answers", async (c) => {
  if (viaAiToken(c)) return c.json({ success: false, error: "Only you can see this, in Hookka itself." }, 403);
  const all = role(c) === "SUPER_ADMIN";
  const rows = await listWrongAnswers(c.var.DB, all ? null : uid(c));
  return c.json({ success: true, data: { everyone: all, rows } });
});

/**
 * Activity › Wrong answers › "Open last report" (PR F): the newest weekly AI
 * report. Super Admin reads the full text; everyone else reads the counts-only
 * text, with no names and no one's question. Never an AI token.
 */
app.get("/me/weekly-report", async (c) => {
  if (viaAiToken(c)) return c.json({ success: false, error: "Only you can see this, in Hookka itself." }, 403);
  const r = await latestReport(c.var.DB);
  return c.json({ success: true, data: { report: r ? reportFor(r, role(c) === "SUPER_ADMIN") : null } });
});

/**
 * Activity › AI changes (owner 2026-12-16, PR B): the changes the AI made in the
 * last 30 days with their Undo state. Staff: their own; Super Admin: everyone's
 * (or one person's with ?userId=). Never from an AI token.
 */
app.get("/me/ai-changes", async (c) => {
  if (viaAiToken(c)) return c.json({ success: false, error: "Only you can see this, in Hookka itself." }, 403);
  const all = role(c) === "SUPER_ADMIN";
  const who = all ? c.req.query("userId") || null : uid(c);
  const rows = await listAiChanges(c.var.DB, { userId: uid(c), superAdmin: all }, who);
  return c.json({ success: true, data: { everyone: all && !who, rows } });
});

/**
 * Undo by reversal: within 7 days, the person who made the change or a Super
 * Admin. Builds the reverse from the stored before-read, refuses if the record
 * changed since (stale), and puts it in the caller's Approvals — it runs only
 * on their Approve (approveInApp: switches, stale re-read, permission, audit).
 * Never deletes; the original stays in the history. Never from an AI token.
 */
app.post("/me/ai-changes/:id/undo", async (c) => {
  if (viaAiToken(c)) return c.json({ success: false, error: "Only you can undo this, in Hookka itself." }, 403);
  const id = c.req.param("id");
  // A row of a bulk change has its own id: <approval id>.r<row> (PR E).
  if (!/^mcpa_[a-f0-9]{24}(\.r\d{1,3})?$/.test(id)) return c.json({ success: false, error: "Unknown AI change." }, 400);
  const o = await proposeUndo({ db: c.var.DB, read: sessionRead(c), can: (r, a) => hasPermission(c, r, a), role: role(c), userId: uid(c) }, id);
  if (!o.ok) return c.json({ success: false, error: o.text }, (o.status >= 400 && o.status < 600 ? o.status : 400) as 400);
  await emitAudit(c, { resource: "ai-connector", resourceId: `undo:${id}`, action: "undo-requested", before: { change: id }, after: { approvalId: o.approvalId, waitsForApprove: true }, source: "ai-connector" });
  return c.json({ success: true, data: { message: o.text, approvalId: o.approvalId } });
});

/**
 * "Approve all" / "Reject all" (owner 2026-12-16). Server-side, the caller's
 * own waiting rows only (approvalsFor reads user_id = the caller; any other id
 * is refused). Each row is still claimed, re-read, run and audited one by one,
 * exactly like a single Approve; one row failing does not stop the rest. Never
 * from an AI token. Returns the outcome per row.
 */
app.post("/me/approvals/bulk", async (c) => {
  if (viaAiToken(c)) return c.json({ success: false, error: "Only you can approve this, in Hookka itself." }, 403);
  const body = (await c.req.json().catch(() => ({}))) as { action?: unknown; ids?: unknown };
  if (body.action !== "approve" && body.action !== "reject") return c.json({ success: false, error: "action must be approve or reject" }, 400);
  if (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.length > 50 || !body.ids.every((x) => typeof x === "string")) {
    return c.json({ success: false, error: "ids must be a list of 1 to 50 approval ids" }, 400);
  }
  const results = await bulkDecide({ db: c.var.DB, userId: uid(c), userName: uid(c), read: async () => ({ status: 500, body: null }), write: async () => ({ status: 500, body: null }), can: async () => false }, body.action, body.ids as string[], async (id) => {
    // The real single-row Approve, with this session's reads, writes, permission check and audit.
    const o = await approveOne(c, id);
    if (o.status >= 500) console.error("[mcp-admin] in-app bulk approval failed:", o.text.slice(0, 300));
    return o;
  });
  return c.json({ success: true, data: { results, done: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length } });
});

// ── "Away? Let someone approve for you" (PR C, lib/mcp-delegation.ts) ──────
// Every rule is enforced in the lib (AI tokens, 30 days, no chains, never
// payroll / payment vouchers, the delegate's own permission at approve time);
// these handlers only pass the session in.

const auditFn = (c: Context<Env>): AuditFn => async (e) => {
  await emitAudit(c, { resource: e.resource, resourceId: e.resourceId, action: e.action, before: e.before ?? undefined, after: e.after, source: "ui" });
};

app.get("/me/delegation", async (c) => {
  if (viaAiToken(c)) return c.json({ success: false, error: "Only you can see this, in Hookka itself." }, 403);
  const db = c.var.DB;
  const me = uid(c);
  const mine = await activeDelegationOf(db, me);
  const toMe = await delegationsToMe(db, me);
  const decisions = await decisionsForOwner(db, me);
  const names = new Map<string, string>();
  const nameOf = async (id: string) => {
    if (!names.has(id)) names.set(id, (await userName(c, id)) || id);
    return names.get(id)!;
  };
  return c.json({
    success: true,
    data: {
      mine: mine ? { id: mine.id, delegateId: mine.delegateId, delegateName: await nameOf(mine.delegateId), endsAt: mine.endsAt, note: mine.note, startedAt: mine.startsAt } : null,
      forOthers: await Promise.all(toMe.map(async (d) => ({ ownerId: d.ownerId, ownerName: await nameOf(d.ownerId), endsAt: d.endsAt, note: d.note }))),
      decisions: await Promise.all(decisions.map(async (x) => ({ ...x, delegateName: await nameOf(x.delegateId) }))),
    },
  });
});

/** Who can be picked: active accounts of the same company, not me (the server checks again on Start). */
app.get("/me/delegation/colleagues", async (c) => {
  if (viaAiToken(c)) return c.json({ success: false, error: "Only you can see this, in Hookka itself." }, 403);
  const org = String((c as unknown as { get: (k: string) => unknown }).get("orgId") ?? DEFAULT_ORG_ID);
  const res = await c.var.DB.prepare("SELECT id, displayName, email FROM users WHERE isActive = 1 AND (orgId = ? OR orgId IS NULL) ORDER BY displayName").bind(org).all<Record<string, unknown>>();
  const me = uid(c);
  const people = (res.results ?? []).filter((r) => s(r, "id") !== me).map((r) => ({ id: s(r, "id"), name: s(r, "display_name", "displayName", "displayname", "email") }));
  return c.json({ success: true, data: { people } });
});

app.post("/me/delegation", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const org = String((c as unknown as { get: (k: string) => unknown }).get("orgId") ?? DEFAULT_ORG_ID);
  const r = await startDelegation(
    {
      db: c.var.DB,
      audit: auditFn(c),
      colleague: async (id) => {
        const u = await c.var.DB.prepare("SELECT id, displayName, email, isActive, orgId FROM users WHERE id = ?").bind(id).first<Record<string, unknown>>().catch(() => null);
        if (!u) return null;
        const uOrg = s(u, "org_id", "orgId");
        return { id, name: s(u, "display_name", "displayName", "displayname", "email"), active: (u.isActive ?? u.is_active) == 1 && (!uOrg || uOrg === org) };
      },
    },
    { userId: uid(c), viaAiToken: viaAiToken(c), role: role(c) },
    body,
  );
  return r.ok ? c.json({ success: true, data: { id: r.delegation.id, endsAt: r.delegation.endsAt } }) : c.json({ success: false, error: r.error }, r.status as 400);
});

// ── "Everyone" view for a Super Admin (owner 2026-12-17, lib/mcp-approval-oversight.ts) ──
// Every person's AI changes; a Super Admin may STOP someone else's waiting one,
// never approve it (the in-app Approve claims only the caller's own rows).

app.get("/me/approvals/everyone", async (c) => {
  const r = await everyoneApprovals({ db: c.var.DB, nameOf: (id) => userName(c, id), loginOf: (id) => userLogin(c, id) }, { userId: uid(c), role: role(c), viaAiToken: viaAiToken(c) });
  if (r.ok) {
    await nameCustomers(c, r.rows);
    await nameProducts(c, r.rows);
  }
  return r.ok ? c.json({ success: true, data: { approvals: r.rows } }) : c.json({ success: false, error: r.error }, r.status as 403);
});

app.post("/me/approvals/:id/stop", async (c) => {
  const db = c.var.DB;
  const r = await stopOthers(
    {
      db,
      audit: auditFn(c),
      notify: async (ownerId, title, message) => {
        await ensureNotificationsUserColumn(db);
        const u = await db.prepare("SELECT orgId FROM users WHERE id = ?").bind(ownerId).first<Record<string, unknown>>().catch(() => null);
        await db
          .prepare(
            `INSERT INTO notifications (id, type, title, message, severity, is_read, link, created_at, org_id, user_id)
             VALUES (?, 'SYSTEM', ?, ?, 'WARNING', 0, '/settings/ai-connector#ai-approvals', ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
          )
          .bind(`aistop-${c.req.param("id")}`, title, message, new Date().toISOString(), (u && s(u, "org_id", "orgId", "orgid")) || DEFAULT_ORG_ID, ownerId)
          .run();
      },
    },
    { userId: uid(c), role: role(c), viaAiToken: viaAiToken(c) },
    c.req.param("id"),
  );
  return r.ok ? c.json({ success: true, data: { message: "Stopped. Nothing was changed; the person was told." } }) : c.json({ success: false, error: r.error }, r.status as 400);
});

app.post("/me/delegation/:id/stop", async (c) => {
  const r = await stopDelegation({ db: c.var.DB, audit: auditFn(c) }, { userId: uid(c), viaAiToken: viaAiToken(c) }, c.req.param("id"));
  return r.ok ? c.json({ success: true, data: { message: "Stopped. Your approvals come only to you again." } }) : c.json({ success: false, error: r.error }, r.status as 400);
});

app.post("/me/delegated/:id/:decision{approve|reject}", async (c) => {
  const decision = c.req.param("decision") as "approve" | "reject";
  const o = await decideAsDelegate(
    {
      db: c.var.DB,
      can: (r, a) => hasPermission(c, r, a),
      role: role(c),
      audit: auditFn(c),
      approveAs: (ownerId, id) => approveOne(c, id, ownerId),
    },
    { userId: uid(c), viaAiToken: viaAiToken(c), role: role(c) },
    c.req.param("id"),
    decision,
  );
  if (o.status >= 500) console.error("[mcp-admin] delegated decision failed:", o.text.slice(0, 300));
  return o.ok ? c.json({ success: true, data: { message: o.text } }) : c.json({ success: false, error: o.text }, (o.status >= 400 && o.status < 600 ? o.status : 400) as 400);
});

// ── Super Admin ─────────────────────────────────────────────────────────────

app.get("/admin/overview", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  const db = c.var.DB;
  await ensureMcpTables(db);
  // Who is connected, allowed and asking, and the switches: read again right after each change (C29).
  const fresh = freshReads(db);
  const now = new Date();
  const nowIso = now.toISOString();
  const myDay = new Date(now.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10); // Malaysia date
  const dayStart = new Date(`${myDay}T00:00:00+08:00`).toISOString();
  const weekAgo = new Date(now.getTime() - 7 * 24 * 3600 * 1000).toISOString();
  const userFilter = c.req.query("userId") ?? "";

  const dayAgo = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
  const eightDaysAgo = new Date(now.getTime() - 8 * 24 * 3600 * 1000).toISOString();
  const monthAgo = new Date(now.getTime() - 30 * 24 * 3600 * 1000).toISOString();
  const [conns, allowedRows, reqs, calls, today, week, timing, gaps] = await Promise.all([
    fresh
      .prepare(
        `SELECT t.id, t.user_id, t.created_at, t.last_used_at, cl.client_name, u.displayName AS display_name, u.email, u.role
           FROM mcp_tokens t
           LEFT JOIN mcp_oauth_clients cl ON cl.client_id = t.client_id
           LEFT JOIN users u ON u.id = t.user_id
          WHERE t.revoked_at IS NULL AND t.refresh_expires_at > ?
          ORDER BY COALESCE(t.last_used_at, t.created_at) DESC`,
      )
      .bind(nowIso)
      .all<Record<string, unknown>>(),
    fresh
      .prepare(
        `SELECT a.user_id, a.approved_at, u.displayName AS display_name, u.email, u.role
           FROM mcp_access a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.approved_at DESC`,
      )
      .all<Record<string, unknown>>(),
    fresh
      .prepare(
        `SELECT r.id, r.user_id, r.reason, r.status, r.created_at, u.displayName AS display_name, u.email, u.role
           FROM mcp_access_requests r LEFT JOIN users u ON u.id = r.user_id
          WHERE r.status = 'PENDING' ORDER BY r.created_at ASC`,
      )
      .all<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT k.*, cl.client_name, u.displayName AS display_name, u.email
           FROM mcp_calls k
           LEFT JOIN mcp_oauth_clients cl ON cl.client_id = k.client_id
           LEFT JOIN users u ON u.id = k.user_id
          ${userFilter ? "WHERE k.user_id = ?" : ""}
          ORDER BY k.created_at DESC LIMIT 200`,
      )
      .bind(...(userFilter ? [userFilter] : []))
      .all<Record<string, unknown>>(),
    db
      .prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN ok = 0 AND status = 403 THEN 1 ELSE 0 END) AS refused FROM mcp_calls WHERE created_at >= ?")
      .bind(dayStart)
      .first<Record<string, unknown>>(),
    db
      .prepare("SELECT user_id, COUNT(*) AS n FROM mcp_calls WHERE created_at >= ? GROUP BY user_id")
      .bind(weekAgo)
      .all<Record<string, unknown>>(),
    // Latency per tool (round 3): the last 24 h against the 7 days before.
    // mcp_calls.ms has been logged since launch, so the earlier window is the
    // "before" for any change shipped in the last day.
    db
      .prepare(
        `SELECT tool, ms, note, created_at FROM mcp_calls
          WHERE created_at >= ? AND COALESCE(client_id, '') <> ? AND COALESCE(status, 0) <> 429
          ORDER BY created_at DESC LIMIT 20000`,
      )
      .bind(eightDaysAgo, LEAK_CHECK_CLIENT_ID)
      .all<Record<string, unknown>>(),
    // Help gap log (owner 2026-11-27): how_to / explain_error / … questions that
    // found no guide, personal data already stripped when logged (mcp-howto.ts scrubQuestion).
    db
      .prepare(
        `SELECT tool, target, COUNT(*) AS n, MAX(created_at) AS last_at FROM mcp_calls
          WHERE note = ? AND created_at >= ? AND COALESCE(target, '') <> ''
          GROUP BY tool, target ORDER BY n DESC, last_at DESC LIMIT 50`,
      )
      .bind(NO_GUIDE_NOTE, monthAgo)
      .all<Record<string, unknown>>(),
  ]);
  const timingRows = (timing.results ?? []).map((r) => ({ tool: s(r, "tool"), ms: n(r, "ms"), note: s(r, "note"), at: s(r, "created_at", "createdAt") }));
  const weekBy = new Map((week.results ?? []).map((r) => [s(r, "user_id", "userId"), n(r, "n")]));
  const actionsOn = await actionsEnabled(db);
  const connections = (conns.results ?? []).map((r) => ({ ...tokenRow(r), callsWeek: weekBy.get(s(r, "user_id", "userId")) ?? 0 }));
  const apps: Record<string, number> = {};
  for (const x of connections) apps[x.app] = (apps[x.app] ?? 0) + 1;
  return c.json({
    success: true,
    data: {
      connectorUrl: `${new URL(c.req.url).origin}/api/mcp`,
      actionsEnabled: actionsOn,
      writeActions: await writeActionSwitches(db),
      changeModules: catalogModules().map((m) => ({ ...m })),
      moduleSwitches: await moduleSwitches(db),
      // AI permissions tab (redesign 2026-12-16): every row, its level, and which preset matches.
      plan: await readPlan(fresh),
      limits: LIMITS,
      latency: {
        last24h: latencyByTool(timingRows.filter((r) => r.at >= dayAgo)),
        previous7d: latencyByTool(timingRows.filter((r) => r.at < dayAgo)),
      },
      stats: {
        allowed: (allowedRows.results ?? []).length,
        connectedPeople: new Set(connections.map((x) => x.userId)).size,
        connectedApps: apps,
        callsToday: today ? n(today, "n") : 0,
        refusedToday: today ? n(today, "refused") : 0,
      },
      connections,
      allowed: (allowedRows.results ?? []).map((r) => ({
        userId: s(r, "user_id", "userId"),
        name: s(r, "display_name", "displayName", "displayname", "email"),
        role: s(r, "role"),
        approvedAt: s(r, "approved_at", "approvedAt"),
      })),
      requests: (reqs.results ?? []).map((r) => ({
        id: s(r, "id"),
        userId: s(r, "user_id", "userId"),
        name: s(r, "display_name", "displayName", "displayname", "email"),
        role: s(r, "role"),
        reason: s(r, "reason"),
        at: s(r, "created_at", "createdAt"),
      })),
      calls: (calls.results ?? []).map(callRow),
      noGuide: (gaps.results ?? []).map((r) => ({ tool: s(r, "tool"), question: s(r, "target"), count: n(r, "n"), lastAt: s(r, "last_at", "lastAt") })),
    },
  });
});

async function grant(c: Context<Env>, userId: string): Promise<void> {
  await c.var.DB
    .prepare(
      `INSERT INTO mcp_access (user_id, approved_by, approved_at) VALUES (?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET approved_by = excluded.approved_by, approved_at = excluded.approved_at`,
    )
    .bind(userId, uid(c), new Date().toISOString())
    .run();
}

async function notifyUsers(c: Context<Env>, userIds: string[], title: string, message: string): Promise<void> {
  try {
    const db = c.var.DB;
    await ensureNotificationsUserColumn(db);
    const us = await db.prepare(`SELECT id, orgId FROM users WHERE id IN (${userIds.map(() => "?").join(",")})`).bind(...userIds).all<Record<string, unknown>>();
    const orgOf = new Map((us.results ?? []).map((u) => [s(u, "id"), s(u, "orgId", "orgid")]));
    const at = new Date().toISOString();
    await db.batch(
      userIds.map((userId) =>
        db
          .prepare(
            `INSERT INTO notifications (id, type, title, message, severity, is_read, link, created_at, org_id, user_id)
             VALUES (?, 'SYSTEM', ?, ?, 'INFO', 0, '/settings/ai-connector', ?, ?, ?)`,
          )
          .bind(`mcpn_${randomToken(10)}`, title, message, at, orgOf.get(userId) || DEFAULT_ORG_ID, userId),
      ),
    );
  } catch (e) {
    console.warn("[mcp-admin] notify failed:", e instanceof Error ? e.message : String(e));
  }
}

/** The person hears what was decided about their request. */
const tellDecision = (c: Context<Env>, userIds: string[], decision: "approve" | "reject"): Promise<void> =>
  decision === "approve"
    ? notifyUsers(c, userIds, "AI Connector approved", "You can now connect Claude or ChatGPT to Hookka ERP. Open Settings › AI Connector for the steps.")
    : notifyUsers(c, userIds, "AI Connector request declined", "Your admin declined the AI Connector request.");

/** Several requests at once: all or none, one audit entry each (lib/mcp-people-lists.ts). */
app.post("/admin/requests/decide", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  const body = (await c.req.json().catch(() => ({}))) as { ids?: unknown; decision?: unknown };
  if (body.decision !== "approve" && body.decision !== "reject") return c.json({ success: false, error: "approve or reject" }, 400);
  const list = idList(body.ids, "request");
  const r = list.ok ? await decideRequests(c.var.DB, list.ids, body.decision, uid(c), auditStatement(c)) : list;
  if (!r.ok) return c.json({ success: false, error: r.error }, r.status);
  await tellDecision(c, r.userIds, body.decision);
  return c.json({ success: true, data: { decided: list.ok ? list.ids.length : 0 } });
});

app.post("/admin/requests/:id/:decision", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  const db = c.var.DB;
  await ensureMcpTables(db);
  const decision = c.req.param("decision");
  if (decision !== "approve" && decision !== "reject") return c.json({ success: false, error: "approve or reject" }, 400);
  const id = c.req.param("id");
  const r = await db
    .prepare("UPDATE mcp_access_requests SET status = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'PENDING' RETURNING user_id")
    .bind(decision === "approve" ? "APPROVED" : "REJECTED", uid(c), new Date().toISOString(), id)
    .first<Record<string, unknown>>();
  if (!r) return c.json({ success: false, error: "Request not found or already decided" }, 404);
  const userId = s(r, "user_id", "userId");
  if (decision === "approve") await grant(c, userId);
  await tellDecision(c, [userId], decision);
  await emitAudit(c, { resource: "ai-connector", resourceId: userId, action: "update", after: { request: id, decision } });
  return c.json({ success: true });
});

app.post("/admin/access", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  await ensureMcpTables(c.var.DB);
  const body = (await c.req.json().catch(() => ({}))) as { userId?: unknown };
  const userId = typeof body.userId === "string" ? body.userId : "";
  const u = userId ? await c.var.DB.prepare("SELECT id FROM users WHERE id = ?").bind(userId).first() : null;
  if (!u) return c.json({ success: false, error: "User not found" }, 404);
  await grant(c, userId);
  await c.var.DB.prepare("UPDATE mcp_access_requests SET status = 'APPROVED', decided_by = ?, decided_at = ? WHERE user_id = ? AND status = 'PENDING'").bind(uid(c), new Date().toISOString(), userId).run();
  await notifyUsers(c, [userId], "AI Connector turned on", "You can now connect Claude or ChatGPT to Hookka ERP. Open Settings › AI Connector for the steps.");
  await emitAudit(c, { resource: "ai-connector", resourceId: userId, action: "create", after: { access: true } });
  return c.json({ success: true });
});

app.delete("/admin/access/:userId", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  await ensureMcpTables(c.var.DB);
  const userId = c.req.param("userId");
  await c.var.DB.prepare("DELETE FROM mcp_access WHERE user_id = ?").bind(userId).run();
  const revoked = await revokeUserTokens(c.var.DB, userId);
  await emitAudit(c, { resource: "ai-connector", resourceId: userId, action: "delete", after: { access: false, revoked } });
  return c.json({ success: true, data: { revoked } });
});

/** Take access from several people at once: all or none, one audit entry each. */
app.post("/admin/access/remove", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  const body = (await c.req.json().catch(() => ({}))) as { userIds?: unknown };
  const list = idList(body.userIds, "person");
  const r = list.ok ? await removeAccess(c.var.DB, list.ids, auditStatement(c)) : list;
  return r.ok ? c.json({ success: true, data: { removed: r.removed } }) : c.json({ success: false, error: r.error }, r.status);
});

app.post("/admin/revoke", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  const body = (await c.req.json().catch(() => ({}))) as { tokenId?: unknown; userId?: unknown; tokenIds?: unknown };
  if (body.tokenIds !== undefined) return disconnectList(c, body.tokenIds);
  let revoked = 0;
  if (typeof body.tokenId === "string" && body.tokenId) revoked = await revokeToken(c.var.DB, body.tokenId);
  else if (typeof body.userId === "string" && body.userId) revoked = await revokeUserTokens(c.var.DB, body.userId);
  else return c.json({ success: false, error: "tokenId or userId required" }, 400);
  await emitAudit(c, { resource: "ai-connector", resourceId: String(body.tokenId ?? body.userId), action: "delete", after: { disconnected: revoked } });
  return c.json({ success: true, data: { revoked } });
});

// "Allow AI actions (meetings, email)". Off by default; while off, propose_* and
// confirm_action answer "AI actions are switched off by your admin".
app.post("/admin/actions", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  const body = (await c.req.json().catch(() => ({}))) as { enabled?: unknown };
  if (typeof body.enabled !== "boolean") return c.json({ success: false, error: "enabled (true / false) required" }, 400);
  await setActionsEnabled(c.var.DB, body.enabled, uid(c));
  await emitAudit(c, { resource: "ai-connector", resourceId: "actions", action: "update", after: { actionsEnabled: body.enabled } });
  return c.json({ success: true, data: { actionsEnabled: body.enabled } });
});

// Round 4b: one switch per write action (Mail Center reply, notes, PO approval),
// default OFF, each only effective while "Allow AI actions" is on too.
app.post("/admin/write-actions", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  const body = (await c.req.json().catch(() => ({}))) as { action?: unknown; enabled?: unknown };
  if (!WRITE_ACTIONS.includes(body.action as WriteAction)) return c.json({ success: false, error: `action must be one of ${WRITE_ACTIONS.join(", ")}` }, 400);
  if (typeof body.enabled !== "boolean") return c.json({ success: false, error: "enabled (true / false) required" }, 400);
  const action = body.action as WriteAction;
  await setWriteActionSwitch(c.var.DB, action, body.enabled, uid(c));
  await emitAudit(c, { resource: "ai-connector", resourceId: `action:${action}`, action: "update", after: { [action]: body.enabled } });
  return c.json({ success: true, data: { writeActions: await writeActionSwitches(c.var.DB) } });
});

/** Round 5: one switch per ERP module for AI changes, and one more for its high-risk changes. Both default OFF. */
app.post("/admin/module-switches", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  const body = (await c.req.json().catch(() => ({}))) as { module?: unknown; high?: unknown; enabled?: unknown };
  const mods = catalogModules();
  const mod = mods.find((m) => m.module === body.module);
  if (!mod) return c.json({ success: false, error: "module must be one of the listed ERP modules" }, 400);
  if (typeof body.enabled !== "boolean") return c.json({ success: false, error: "enabled (true / false) required" }, 400);
  const high = body.high === true;
  if (high && !mod.high) return c.json({ success: false, error: `${mod.module} has no high-risk changes` }, 400);
  await setModuleSwitch(c.var.DB, mod.module, high, body.enabled, uid(c));
  await emitAudit(c, { resource: "ai-connector", resourceId: `module${high ? "-high" : ""}:${mod.module}`, action: "update", after: { [`${mod.module}${high ? " (high-risk)" : ""}`]: body.enabled } });
  return c.json({ success: true, data: { moduleSwitches: await moduleSwitches(c.var.DB) } });
});

/**
 * AI permissions tab (redesign 2026-12-16): set many switches in ONE call and
 * ONE transaction — a preset (read / everyday / full) or a list of
 * {module, normal, high}. Everyday and Full access also turn the main switch
 * on; Read-only leaves it as it is. One audit entry per switch that changed.
 */
app.post("/admin/switches", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  const body = (await c.req.json().catch(() => ({}))) as { preset?: unknown; switches?: unknown };
  let list: SwitchSet[];
  let main: boolean | undefined;
  if (body.preset !== undefined) {
    if (body.preset !== "read" && body.preset !== "everyday" && body.preset !== "full") return c.json({ success: false, error: "preset must be read, everyday or full" }, 400);
    list = presetSwitches(body.preset as Preset);
    main = body.preset === "read" ? undefined : true;
  } else {
    const v = validateSwitchList(body.switches);
    if (!v.ok) return c.json({ success: false, error: v.error }, 400);
    list = v.list;
  }
  // What is on now decides what is written, so it is never a remembered read (C29).
  const db = freshReads(c.var.DB);
  // One audit row per changed switch, in the same transaction as the switches.
  const changes = await applySwitchList(db, list, uid(c), main, (ch) =>
    buildAuditStatement(c, { resource: "ai-connector", resourceId: `switch:${ch.key}`, action: "update", before: { [ch.label]: ch.from }, after: { [ch.label]: ch.to } }),
  );
  return c.json({ success: true, data: { changed: changes.length, plan: await readPlan(db) } });
});

// ── leak check (Super Admin) ────────────────────────────────────────────────
// Runs the connector's real read path AS the chosen account over every list
// endpoint, a page at a time (the page loops `offset` until `done`). Field
// names and outcomes only, never values. See lib/mcp-leak-check.ts.
const LEAK_CLIENT_ID = LEAK_CHECK_CLIENT_ID; // excluded from the rate limit and the latency figures
const LEAK_PAGE = 20;

app.post("/admin/leak-check", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  const db = c.var.DB;
  await ensureMcpTables(db);
  const body = (await c.req.json().catch(() => ({}))) as { userId?: unknown; offset?: unknown };
  const userId = typeof body.userId === "string" ? body.userId : "";
  const offset = Math.max(0, Number(body.offset) || 0);
  const u = userId ? await db.prepare("SELECT id, role, isActive, displayName, email, orgId FROM users WHERE id = ?").bind(userId).first<Record<string, unknown>>() : null;
  if (!u) return c.json({ success: false, error: "User not found" }, 404);
  const r = s(u, "role").toUpperCase();
  if (r === "SUPER_ADMIN" || r === "ADMIN") return c.json({ success: false, error: "Admins see everything — pick a staff account." }, 400);
  if (n(u, "isActive", "isactive") !== 1) return c.json({ success: false, error: "That account is inactive." }, 400);
  if (!(await hasMcpAccess(db, userId, r))) return c.json({ success: false, error: "Approve this account for AI Connector first (it needs access to be checked)." }, 400);

  await db
    .prepare("INSERT INTO mcp_oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, 'Leak check', '[]', ?) ON CONFLICT (client_id) DO NOTHING")
    .bind(LEAK_CLIENT_ID, new Date().toISOString())
    .run();
  const paths = leakCheckTargets(mcpAppRoutes());
  const page = paths.slice(offset, offset + LEAK_PAGE);
  const tok = await issueTokens(db, userId, LEAK_CLIENT_ID);
  const rows: LeakRow[] = [];
  // The staff member's identity, exactly as the door would build it. Each call
  // runs in THIS request with their role on the context (runToolAs) — no second
  // trip through /api/mcp, which refused these tokens on prod (BUG-2026-11-25-559).
  const who = {
    tokenId: tok.tokenId,
    userId,
    clientId: LEAK_CLIENT_ID,
    role: r,
    orgId: s(u, "orgId", "orgid", "org_id") || null,
    name: s(u, "display_name", "displayName", "displayname", "email"),
  };
  try {
    // One at a time: the calls share this request's context (the person's role
    // is set on it for each call). In-process tool calls, no query of their own
    // — the one entry in tests/no-query-in-loop.baseline.json for this file.
    for (const path of page) {
      try {
        const tool = path.startsWith("tool:") ? LEAK_CHECK_TOOLS.find((t) => `tool:${t.name}` === path) : undefined;
        const res = tool
          ? await runToolAs(c, who, tok.accessToken, tool.name, tool.args)
          : await runToolAs(c, who, tok.accessToken, "erp_get", { path, query: { limit: 5, page: 1 } });
        rows.push(analyseToolText(path, res.content.map((x) => ("text" in x ? x.text : "")).join(""), !!res.isError));
      } catch (e) {
        rows.push({ path, outcome: "error", status: e instanceof Error ? e.message : String(e), hidden: [], kept: [], keptExpected: false });
      }
    }
  } finally {
    await revokeToken(db, tok.tokenId);
  }
  if (offset === 0) await emitAudit(c, { resource: "ai-connector", resourceId: userId, action: "update", after: { leakCheck: true, endpoints: paths.length } });
  return c.json({
    success: true,
    data: { person: s(u, "display_name", "displayName", "displayname", "email"), role: r, total: paths.length, offset, next: offset + page.length, done: offset + page.length >= paths.length, rows },
  });
});

export default app;
