// ---------------------------------------------------------------------------
// audit-events read endpoint — feeds the AuditHistoryPanel component on
// every detail page (Sales / RD / Consignment / Customer / etc.). Returns
// the time-ordered audit_events for a single resource+resourceId pair, so
// the operator can see "who changed what and when" at a glance.
//
//   GET /api/audit-events?resource=sales-orders&resourceId=so-abc123
//
// Reads audit_events.beforeJson / afterJson as raw JSON strings — the SPA
// is in the better position to compute a field-level diff because it
// already knows which keys are user-meaningful (Total / Balance / Items)
// vs noise (updatedAt timestamps that change on every save).
//
// Permission: piggyback on the resource's read permission — if you can
// see the SO, you can see its history, without the fields its own page leaves
// out for you (lib/history-fields.ts). We intentionally do NOT gate this
// behind a separate audit-read permission because the alternative (every
// staff role explicitly granted audit:read) was just shipping a dead-
// permission to every role anyway.
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Env } from "../worker";
import { hasPermission, requirePermission } from "../lib/rbac";
import { historyForReader } from "../lib/history-fields";
import { mayReadAudit } from "../lib/audit-modules";
import { auditTsNear } from "../lib/audit-window";
import { getOrgId } from "../lib/tenant";
import { isCustomerScoped, scopedRecordRefusal, type RecordKind } from "../lib/customer-scope";

const app = new Hono<Env>();

// A salesperson reads the history of their own (and unassigned) customers'
// records only. A resource in neither list below is refused to them.
const CUSTOMER_RECORDS: Record<string, RecordKind> = {
  customers: "customer",
  "customer-products": "customer_product",
  "sofa-combos": "sofa_combo",
  "sales-orders": "sales_order",
  sales_orders: "sales_order",
  "delivery-orders": "delivery_order",
  delivery_orders: "delivery_order",
  "delivery-returns": "delivery_return",
  invoices: "invoice",
  "service-cases": "service_case",
  service_cases: "service_case",
  "service-orders": "service_order",
  service_orders: "service_order",
  consignments: "consignment_note",
  "consignment-notes": "consignment_note",
  "consignment-orders": "consignment_order",
  "production-orders": "production_order",
  "job-cards": "job_card",
};
const NO_CUSTOMER_RESOURCES = new Set(["products", "product-prices", "bom-templates", "work-orders"]);

type AuditRow = {
  id: string;
  actorUserId: string | null;
  actorUserName: string | null;
  actorRole: string | null;
  resource: string;
  resourceId: string;
  action: string;
  beforeJson: string | null;
  afterJson: string | null;
  source: string;
  ipAddress: string | null;
  userAgent: string | null;
  ts: string;
};

// GET /api/audit-events?resource=X&resourceId=Y
//
// Required: resource + resourceId. Returns the last 200 events for that
// pair, newest first. The cap exists because no UI surface needs the
// full history at once — older events can be paged in via ?before=ts on
// a later iteration when someone hits a 200-event ceiling.
app.get("/", async (c) => {
  const resource = c.req.query("resource");
  const resourceId = c.req.query("resourceId");
  if (!resource || !resourceId) {
    return c.json(
      { success: false, error: "resource and resourceId query params are required" },
      400,
    );
  }

  // The header above has always DESCRIBED this piggyback rule — "if you can
  // read the resource, you can read its audit trail" — but no code implemented
  // it. Until now every authenticated session could read the before/after
  // snapshots of any record, including user rows, across every company.
  //
  // Gating on the CALLER-SUPPLIED `resource` is safe precisely because the same
  // value narrows the query below: you are checked against the resource whose
  // rows you get back, so naming one you may read cannot hand you another's.
  // "work-orders" is no permission of its own: its history opens with the module
  // that owns it, the same mapping /feed uses.
  const denied = resource === "work-orders"
    ? await requirePermission(c, "production-orders", "read")
    : await requirePermission(c, resource, "read");
  if (denied) return denied;

  if (isCustomerScoped(c) && !NO_CUSTOMER_RESOURCES.has(resource)) {
    const kind = CUSTOMER_RECORDS[resource];
    if (!kind) {
      return c.json({ success: false, error: "This change history is not available to sales accounts." }, 403);
    }
    if (await scopedRecordRefusal(c, kind, resourceId)) {
      return c.json({ success: false, error: "Not found" }, 404);
    }
  }

  const limitParam = parseInt(c.req.query("limit") ?? "200", 10);
  const limit = Math.min(500, Math.max(1, Number.isFinite(limitParam) ? limitParam : 200));

  // audit_events.org_id exists and was never filtered on, so the trail crossed
  // tenants — prod runs four companies (HOOKKA / OHANA / HOUZS / HKMFG). NULL
  // is admitted for rows written before the column was populated; excluding
  // them would silently hide real history.
  const orgId = getOrgId(c);
  const res = await c.var.DB
    .prepare(
      `SELECT id, actorUserId, actorUserName, actorRole, resource, resourceId,
              action, beforeJson, afterJson, source, ipAddress, userAgent, ts
         FROM audit_events
        WHERE resource = ? AND resourceId = ?
          AND (orgId = ? OR orgId IS NULL)
        ORDER BY ts DESC
        LIMIT ?`,
    )
    .bind(resource, resourceId, orgId, limit)
    .all<AuditRow>();

  // Pass JSON columns through as already-parsed objects so the SPA
  // doesn't have to JSON.parse twice (once in fetchJson, once on the
  // before/after blobs). null-safe: untouched events keep null.
  const data = (res.results ?? []).map((r) => ({
    id: r.id,
    actorUserId: r.actorUserId,
    actorUserName: r.actorUserName,
    actorRole: r.actorRole,
    resource: r.resource,
    resourceId: r.resourceId,
    action: r.action,
    before: r.beforeJson ? safeParse(r.beforeJson) : null,
    after: r.afterJson ? safeParse(r.afterJson) : null,
    source: r.source,
    ipAddress: r.ipAddress,
    userAgent: r.userAgent,
    ts: r.ts,
  }));

  const shown = await historyForReader(c, data);
  return c.json({ success: true, data: shown, total: shown.length });
});

// ---------------------------------------------------------------------------
// GET /api/audit-events/feed — the whole-system change log, scoped to the
// caller (the AI connector's system_changes reads it as the person).
//
//   mode=summary&days=7|30|90
//     counts by resource x action, the top people, changes by source and a
//     daily trend (Malaysia days) over the window.
//   mode=feed&from=YYYY-MM-DD&to=YYYY-MM-DD[&resource][&action][&person]
//            [&document][&limit<=500][&page]
//     the rows themselves, newest first, with their before / after.
//
// Scope: only the resources the caller may read (lib/audit-modules.ts: each
// audit resource maps to its module's read right; sign-in, account,
// permission and settings events are Super Admin only). The org filter is the
// same as GET /, and so are the field rules (lib/history-fields.ts). The
// connector redacts once more per row, identity keys included.
// ---------------------------------------------------------------------------
type FeedRow = AuditRow;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A Malaysia calendar day's start as a UTC ISO time. */
const mytStart = (day: string) => new Date(Date.parse(`${day}T00:00:00+08:00`)).toISOString();

app.get("/feed", async (c) => {
  const orgId = getOrgId(c);
  const role = String((c as unknown as { get: (k: string) => unknown }).get("userRole") ?? "");
  const mode = c.req.query("mode") === "feed" ? "feed" : "summary";
  const now = Date.now();
  let fromIso: string;
  let toIso: string;
  if (mode === "summary") {
    const days = [7, 30, 90].includes(Number(c.req.query("days"))) ? Number(c.req.query("days")) : 7;
    fromIso = new Date(now - days * 86_400_000).toISOString();
    toIso = new Date(now + 60_000).toISOString();
  } else {
    const from = String(c.req.query("from") ?? "");
    const to = String(c.req.query("to") ?? "");
    fromIso = DAY.test(from) ? mytStart(from) : new Date(now - 7 * 86_400_000).toISOString();
    toIso = DAY.test(to) ? new Date(Date.parse(mytStart(to)) + 86_400_000).toISOString() : new Date(now + 60_000).toISOString();
    if (Date.parse(toIso) <= Date.parse(fromIso) || Date.parse(toIso) - Date.parse(fromIso) > 400 * 86_400_000) {
      return c.json({ success: false, error: "from must be before to, at most 400 days apart (YYYY-MM-DD, Malaysia days)" }, 400);
    }
  }
  const near = auditTsNear(fromIso, toIso);
  const base = `(orgId = ? OR orgId IS NULL) AND ${near.sql} AND ts::timestamptz >= ?::timestamptz AND ts::timestamptz < ?::timestamptz`;
  const baseArgs = [orgId, ...near.binds, fromIso, toIso];

  // Which resources changed in the window, and which of them the caller may read.
  const present = await c.var.DB.prepare(`SELECT resource, COUNT(*) AS n FROM audit_events WHERE ${base} GROUP BY resource`)
    .bind(...baseArgs)
    .all<{ resource: string; n: number }>();
  const allowed: string[] = [];
  let hiddenChanges = 0;
  // The row list carries whole records, so a salesperson's holds only what has
  // no customer on it; the summary is counts and names of colleagues.
  const rowsScoped = mode === "feed" && isCustomerScoped(c);
  for (const r of present.results ?? []) {
    if (rowsScoped && !NO_CUSTOMER_RESOURCES.has(r.resource)) hiddenChanges += Number(r.n) || 0;
    else if (await mayReadAudit(r.resource, role, (perm) => hasPermission(c, perm, "read"))) allowed.push(r.resource);
    else hiddenChanges += Number(r.n) || 0;
  }
  const scope = { from: fromIso, to: toIso, modulesShown: allowed.length, changesNotShown: hiddenChanges };
  if (!allowed.length) return c.json({ success: true, mode, scope, data: mode === "feed" ? [] : { byResourceAction: [], topPeople: [], bySource: [], daily: [] } });
  const inList = `resource IN (${allowed.map(() => "?").join(", ")})`;

  if (mode === "summary") {
    const where = `${base} AND ${inList}`;
    const args = [...baseArgs, ...allowed];
    const [byRA, people, sources, daily] = await Promise.all([
      c.var.DB.prepare(`SELECT resource, action, COUNT(*) AS n FROM audit_events WHERE ${where} GROUP BY resource, action ORDER BY n DESC LIMIT 500`).bind(...args).all(),
      c.var.DB.prepare(`SELECT actorUserId, actorUserName, COUNT(*) AS n FROM audit_events WHERE ${where} GROUP BY actorUserId, actorUserName ORDER BY n DESC LIMIT 10`).bind(...args).all(),
      c.var.DB.prepare(`SELECT source, COUNT(*) AS n FROM audit_events WHERE ${where} GROUP BY source ORDER BY n DESC LIMIT 20`).bind(...args).all(),
      c.var.DB.prepare(`SELECT to_char(ts::timestamptz + INTERVAL '8 hours', 'YYYY-MM-DD') AS day, COUNT(*) AS n FROM audit_events WHERE ${where} GROUP BY 1 ORDER BY 1`).bind(...args).all(),
    ]);
    return c.json({ success: true, mode, scope, data: { byResourceAction: byRA.results ?? [], topPeople: people.results ?? [], bySource: sources.results ?? [], daily: daily.results ?? [] } });
  }

  let where = `${base} AND ${inList}`;
  const args: unknown[] = [...baseArgs, ...allowed];
  const resource = String(c.req.query("resource") ?? "").trim();
  const action = String(c.req.query("action") ?? "").trim();
  const person = String(c.req.query("person") ?? "").trim().slice(0, 80);
  const document = String(c.req.query("document") ?? "").trim().slice(0, 80);
  if (resource) {
    where += " AND resource = ?";
    args.push(resource);
  }
  if (action) {
    where += " AND action = ?";
    args.push(action);
  }
  if (person) {
    where += " AND (actorUserId = ? OR LOWER(actorUserName) LIKE ?)";
    args.push(person, `%${person.toLowerCase().replace(/[%_]/g, "")}%`);
  }
  if (document) {
    // The row id, or the document number inside the stored before / after.
    where += " AND (resourceId = ? OR afterJson LIKE ? OR beforeJson LIKE ?)";
    const like = `%"${document.replace(/[%_"\\]/g, "")}"%`;
    args.push(document, like, like);
  }
  const limitN = Number.parseInt(c.req.query("limit") ?? "100", 10);
  const limit = Math.min(500, Math.max(1, Number.isFinite(limitN) ? limitN : 100));
  const pageN = Number.parseInt(c.req.query("page") ?? "1", 10);
  const page = Math.min(1000, Math.max(1, Number.isFinite(pageN) ? pageN : 1));
  /** Stored entries from an offset on, as this reader is shown them. */
  const read = async (size: number, offset: number) => {
    const res = await c.var.DB.prepare(
      `SELECT id, actorUserId, actorUserName, actorRole, resource, resourceId, action, beforeJson, afterJson, source, ipAddress, userAgent, ts
         FROM audit_events WHERE ${where} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`,
    )
      .bind(...args, size, offset)
      .all<FeedRow>();
    const data = (res.results ?? []).map((r) => ({
      id: r.id,
      actorUserId: r.actorUserId,
      actorUserName: r.actorUserName,
      actorRole: r.actorRole,
      resource: r.resource,
      resourceId: r.resourceId,
      action: r.action,
      before: r.beforeJson ? safeParse(r.beforeJson) : null,
      after: r.afterJson ? safeParse(r.afterJson) : null,
      source: r.source,
      ts: r.ts,
    }));
    const readable = await historyForReader(c, data);
    if (!document) return { stored: data.length, readable };
    // A search finds an entry by what the reader is shown of it, not by a hidden field.
    const text = `"${document.replace(/[%_"\\]/g, "")}"`;
    return {
      stored: data.length,
      readable: readable.filter((r, i) => r === data[i] || r.resourceId === document || JSON.stringify([r.before, r.after]).includes(text)),
    };
  };
  const start = (page - 1) * limit;
  if (!document) {
    const { readable } = await read(limit + 1, start);
    return c.json({ success: true, mode, scope, page, limit, hasMore: readable.length > limit, data: readable.slice(0, limit) });
  }
  // Pages and hasMore of a search count only the entries this reader finds.
  const found: Awaited<ReturnType<typeof read>>["readable"] = [];
  const size = Math.min(500, start + limit + 1);
  for (let offset = 0; found.length <= start + limit; offset += size) {
    const part = await read(size, offset);
    found.push(...part.readable);
    if (part.stored < size) break;
  }
  return c.json({ success: true, mode, scope, page, limit, hasMore: found.length > start + limit, data: found.slice(start, start + limit) });
});

// Tolerate corrupted before/after blobs — return null instead of
// throwing so a single malformed row doesn't break the whole history
// load. Real-world cause: a route that JSON.stringified a value
// containing a circular ref or a BigInt; we'd rather show "[unparseable]"
// than 500 the entire endpoint.
function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return { __unparseable: true, raw: s.slice(0, 500) };
  }
}

export default app;
