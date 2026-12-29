// ---------------------------------------------------------------------------
// customer-scope.ts — a salesperson sees their OWN customers' documents only.
//
// Owner 2026-08-04: "只能看到自己顾客的单据" / "只能看到自己的顾客，但可以进行
// 完整操作… 他只是不能操作其他人的顾客."
//
// This is NOT a permission. `requirePermission` answers "may you open Sales
// Orders at all"; it cannot answer "which rows". Those are different questions
// and conflating them is how row-level rules get half-implemented.
//
// ONE CHOKE POINT, on purpose.
// The six affected routes expose 29 GET endpoints between them. Filtering each
// query by hand means 29 chances to miss one, and a missed one is not a broken
// page — it is another salesperson's customer list rendering normally. So the
// filter runs as middleware over the RESPONSE, keyed on the path prefix: a new
// endpoint added to any of these routes tomorrow is covered without anyone
// remembering to cover it.
//
// What it does NOT do, and must not be mistaken for:
//   • it does not restrict writes. A salesperson may only edit their own
//     customers, and that is enforced where the write happens — a filter on the
//     way out cannot stop a PUT on the way in;
//   • it does not hide aggregates computed elsewhere (dashboards, reports).
//     Those live in other routes and are out of this scope by design.
//
// Only roles in SCOPED_ROLES are filtered. Everyone else — office, finance,
// management, super admin — sees the whole book, unchanged.
// ---------------------------------------------------------------------------
import type { Context, Next } from "hono";
import type { Env } from "../worker";

/** Roles that see only their own customers. */
export const SCOPED_ROLES = new Set(["SALES"]);

/**
 * Path prefixes whose payloads carry customer-linked rows.
 *
 * Owner 2026-08-05: "他只会看到自己客户的 Sales Order、DO、DR，还有 Production
 * Order… 可是 service case 和 Service Order，那就是看他自己的客户的."
 *
 * `/api/planning` is deliberately NOT here — the Planning module is seen in
 * full by everyone ("Planning 他也是会直接看完的"). The Delivery Orders page's
 * own Planning TAB is a different thing: it lists sales orders still awaiting a
 * DO, and a sales order narrows to its customer like any other.
 */
export const SCOPED_PREFIXES = [
  "/api/customers",
  "/api/sales-orders",
  "/api/delivery-orders",
  "/api/delivery-returns",
  "/api/production-orders",
  "/api/service-orders",
  "/api/service-cases",
  "/api/invoices",
  "/api/consignments",
  "/api/consignment-notes",
  "/api/consignment-orders",
];

/** Field names a row might carry its customer under. */
const CUSTOMER_KEYS = ["customerId", "customer_id", "customerid"];

/**
 * Field names a row might carry its customer's NAME under.
 *
 * Needed because plenty of list queries select the name and not the id —
 * /api/delivery-orders/pending-sos is one, and it was showing all 116 rows to a
 * salesperson who owns none of them. A row with no recognisable customer is
 * kept by design, so a row identified only by name was indistinguishable from
 * one that genuinely belongs to nobody.
 *
 * The id is still what decides when it is present; this is the fallback.
 */
const CUSTOMER_NAME_KEYS = ["customerName", "customer_name", "customername", "customer"];

export function isScopedPath(path: string): boolean {
  return SCOPED_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`) || path.startsWith(`${p}?`));
}

/**
 * The customers this user must NOT see — assigned to somebody else.
 *
 * Owner ruling 2026-08-04: "当他如果没有被 assign 的时候就是公开的，可是一旦被
 * assign，就只有那个 salesperson 看得到了."
 *
 * So the rule is not "show me mine" — it is "hide what belongs to someone
 * else". An UNASSIGNED customer is public and stays visible to everyone; only
 * an assigned one narrows to its owner. The difference matters: the first
 * reading would make every unclaimed account vanish for the whole sales team,
 * including the ones nobody has picked up yet.
 *
 * Null means no filtering at all (unscoped role). `denyAll` means the lookup
 * failed and nothing may be shown.
 */
export interface CustomerScope {
  forbidden: Set<string>;
  /** Upper-cased names of the same customers, for rows that carry no id. */
  forbiddenNames: Set<string>;
  denyAll: boolean;
}

/** One owner lookup per request: search and the guards ask many times over. */
const scopeOfRequest = new WeakMap<object, Promise<CustomerScope | null>>();

export function foreignCustomerIds(c: Context<Env>): Promise<CustomerScope | null> {
  // Only a signed-in salesperson's answer is kept: an "everyone" remembered
  // from before sign-in would switch the rule off for the whole request.
  if (!isCustomerScoped(c)) return Promise.resolve(null);
  let scope = scopeOfRequest.get(c);
  if (!scope) {
    scope = readForeignCustomers(c);
    scopeOfRequest.set(c, scope);
  }
  return scope;
}

async function readForeignCustomers(c: Context<Env>): Promise<CustomerScope | null> {
  const get = (c as unknown as { get: (k: string) => string | undefined }).get;
  const role = (get.call(c, "userRole") ?? "").toUpperCase();
  if (!SCOPED_ROLES.has(role)) return null;

  const userId = get.call(c, "userId") ?? "";
  if (!userId) {
    return { forbidden: new Set(), forbiddenNames: new Set(), denyAll: true };
  }

  try {
    // Assigned to SOMEBODY, and that somebody is not me. An unassigned row is
    // absent from this set by construction, so it stays public.
    const res = await c.var.DB.prepare(
      "SELECT id, name FROM customers WHERE salesperson_user_id IS NOT NULL AND salesperson_user_id <> ?",
    )
      .bind(userId)
      .all<{ id: string; name: string | null }>();
    const rows = res.results ?? [];
    return {
      forbidden: new Set(rows.map((r) => String(r.id))),
      forbiddenNames: new Set(
        rows
          .map((r) => String(r.name ?? "").trim().toUpperCase())
          .filter((n) => n !== ""),
      ),
      denyAll: false,
    };
  } catch (err) {
    // A failure here must FAIL CLOSED. The alternative — treating an error as
    // "no filter" — turns a transient database blip into a data leak, which is
    // exactly the failure mode this whole module exists to prevent.
    console.error(
      "[customer-scope] owner lookup failed, denying all:",
      err instanceof Error ? err.message : String(err),
    );
    return { forbidden: new Set(), forbiddenNames: new Set(), denyAll: true };
  }
}

/** The customer id a row belongs to, or null when it carries none. */
function customerOf(row: unknown, isCustomerRow: boolean): string | null {
  if (!row || typeof row !== "object") return null;
  const r = row as Record<string, unknown>;
  if (isCustomerRow && r.id != null) return String(r.id);
  for (const k of CUSTOMER_KEYS) {
    if (r[k] != null && String(r[k]).trim() !== "") return String(r[k]);
  }
  return null;
}

/** The customer NAME a row carries, upper-cased, or null. */
function customerNameOf(row: unknown, isCustomerRow: boolean): string | null {
  if (!row || typeof row !== "object") return null;
  const r = row as Record<string, unknown>;
  const keys = isCustomerRow ? ["name", ...CUSTOMER_NAME_KEYS] : CUSTOMER_NAME_KEYS;
  for (const k of keys) {
    const v = r[k];
    // Guard against an object landing here (`customer: { id, name }`) — only a
    // plain scalar is a name.
    if (typeof v === "string" && v.trim() !== "") return v.trim().toUpperCase();
  }
  return null;
}

/**
 * Drop rows the user does not own.
 *
 * A row with NO customer id is KEPT. These payloads carry more than customer
 * rows — option lists, totals, config — and silently blanking them would break
 * the page while looking like a permissions bug. The rule is "hide other
 * people's customers", not "hide anything unrecognised".
 */
export function filterPayload(
  payload: unknown,
  scope: CustomerScope,
  isCustomerRow: boolean,
): { value: unknown; denied: boolean } {
  const blocked = (row: unknown): boolean => {
    if (scope.denyAll) return true;
    const cid = customerOf(row, isCustomerRow);
    // The id is authoritative when present: a row naming a forbidden customer
    // but carrying an id we allow is genuinely ours (a renamed or merged
    // account), and must not be dropped on the name alone.
    if (cid !== null) return scope.forbidden.has(cid);
    const cname = customerNameOf(row, isCustomerRow);
    return cname !== null && scope.forbiddenNames.has(cname);
  };
  if (Array.isArray(payload)) {
    return { value: payload.filter((row) => !blocked(row)), denied: false };
  }
  if (blocked(payload)) return { value: null, denied: true };
  return { value: payload, denied: false };
}

/**
 * The same rule for lists held INSIDE an object, e.g. { ready, planning }: the
 * object itself names no customer, so each list on it is filtered in turn.
 */
export function filterLists(payload: unknown, scope: CustomerScope): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  return Object.fromEntries(
    Object.entries(payload).map(([k, v]) => [k, Array.isArray(v) ? filterPayload(v, scope, false).value : v]),
  );
}

/**
 * Response middleware. Registered ONCE against `/api/*` and gated on the path
 * prefix, so a new endpoint under any scoped route inherits the filter.
 */
export async function customerScopeMiddleware(
  c: Context<Env>,
  next: Next,
): Promise<void> {
  await next();

  if (c.req.method !== "GET") return;
  const path = new URL(c.req.url).pathname;
  if (!isScopedPath(path)) return;

  const scope = await foreignCustomerIds(c);
  if (scope === null) return; // unscoped role — untouched
  // A streamed list ran filterPayload on each batch itself: re-reading it here
  // would build the one big string the stream exists to avoid.
  if ((c as unknown as { get: (k: string) => unknown }).get("rowsCustomerScoped") === true) return;

  const res = c.res;
  if (!res || res.status !== 200) return;
  if (!(res.headers.get("content-type") ?? "").includes("application/json")) return;

  let body: unknown;
  try {
    body = await res.clone().json();
  } catch {
    return; // not JSON we can reason about — leave it alone
  }

  const isCustomerRow = path === "/api/customers" || path.startsWith("/api/customers/");
  let out = body;
  let denied = false;

  if (body && typeof body === "object" && "data" in (body as Record<string, unknown>)) {
    const r = filterPayload((body as Record<string, unknown>).data, scope, isCustomerRow);
    denied = r.denied;
    const { data: _data, ...rest } = body as Record<string, unknown>;
    out = { ...(filterLists(rest, scope) as Record<string, unknown>), data: filterLists(r.value, scope) };
  } else {
    const r = filterPayload(body, scope, isCustomerRow);
    denied = r.denied;
    out = filterLists(r.value, scope);
  }

  if (denied) {
    // Someone else's record: 404, not 403. A 403 confirms the id exists, which
    // is itself a disclosure when ids are guessable.
    c.res = new Response(
      JSON.stringify({ success: false, error: "Not found" }),
      { status: 404, headers: { "content-type": "application/json" } },
    );
    return;
  }

  c.res = new Response(JSON.stringify(out), {
    status: res.status,
    headers: res.headers,
  });
}

/** Is this actor row-scoped at all? Cheap — role only, no database read. */
export function isCustomerScoped(c: Context<Env>): boolean {
  const get = (c as unknown as { get: (k: string) => string | undefined }).get;
  return SCOPED_ROLES.has((get.call(c, "userRole") ?? "").toUpperCase());
}

/**
 * A WHERE fragment that keeps only the rows this actor may see.
 *
 * The response filter above cannot do everything, and pretending otherwise is
 * what the owner caught on 2026-08-05: the Sales Orders GRID was correctly
 * empty while the cards above it read 1,229 orders and RM 1.4m, and the
 * Delivery Orders planning list showed all 116 rows.
 *
 * Two holes, both structural:
 *   • an AGGREGATE is a number, not a row. `/stats` returns counts and totals
 *     with no customer on them, so there is nothing for a row filter to drop —
 *     it has to be computed narrowed in the first place;
 *   • a row is only filtered if it CARRIES a customer id. `/pending-sos`
 *     selects customerName and not customerId, so every row looked
 *     customer-less and was kept, exactly as the filter is documented to do.
 *
 * So the scope also has to exist in SQL, where the count and the rows come from
 * the same predicate and cannot disagree.
 *
 * Returns an empty clause for unscoped roles (and for a scoped role with
 * nothing to hide), so callers can concatenate unconditionally.
 */
export interface ScopeSql {
  clause: string;
  binds: string[];
}

export async function customerScopeSql(
  c: Context<Env>,
  column = "customerId",
): Promise<ScopeSql> {
  const scope = await foreignCustomerIds(c);
  if (scope === null) return { clause: "", binds: [] };
  // Lookup failed — show nothing rather than everything.
  if (scope.denyAll) return { clause: "1 = 0", binds: [] };
  if (scope.forbidden.size === 0) return { clause: "", binds: [] };
  const ids = [...scope.forbidden];
  const holes = ids.map(() => "?").join(", ");
  // A row with NO customer stays visible — unassigned work is public, same
  // rule as the response filter. Only a row belonging to somebody else's
  // customer is removed.
  return {
    clause: `(${column} IS NULL OR ${column} NOT IN (${holes}))`,
    binds: ids,
  };
}

/**
 * The same scope for a table that reaches its customer through a sales order.
 *
 * `production_orders` carries salesOrderId and customerName but no customerId,
 * so it cannot be narrowed directly. Owner 2026-08-05 put production orders in
 * the same bucket as sales orders, which is the right reading — a production
 * order exists because a sales order does.
 *
 * A production order with NO sales order (stock builds, samples) has no
 * customer to belong to and stays visible, same rule as everywhere else.
 */
export async function salesOrderScopeSql(
  c: Context<Env>,
  column = "salesOrderId",
  consignmentColumn = "consignmentOrderId",
): Promise<ScopeSql> {
  const scope = await foreignCustomerIds(c);
  if (scope === null) return { clause: "", binds: [] };
  if (scope.denyAll) return { clause: "1 = 0", binds: [] };
  if (scope.forbidden.size === 0) return { clause: "", binds: [] };
  const ids = [...scope.forbidden];
  const holes = ids.map(() => "?").join(", ");
  // A production order comes from a sales order OR a consignment order, and
  // BOTH carry a customer. Checking only the sales order left every one of the
  // 38 consignment-origin production orders on prod visible to a salesperson
  // who owns none of them — they simply had no salesOrderId to test.
  const notForeign = (col: string, table: string) =>
    `${col} IS NULL OR ${col} = '' OR ${col} NOT IN ` +
    `(SELECT id FROM ${table} WHERE customer_id IN (${holes}))`;
  return {
    clause:
      `((${notForeign(column, "sales_orders")}) AND ` +
      `(${notForeign(consignmentColumn, "consignment_orders")}))`,
    binds: [...ids, ...ids],
  };
}

/**
 * Refuse a WRITE against a customer the actor does not own.
 *
 * The response filter hides other people's customers on the way OUT; it cannot
 * stop a PUT on the way IN. Owner 2026-08-04: "他只是不能操作其他人的顾客" —
 * that half is enforced here, at the write.
 *
 * Returns a Response to send when the write must be refused, or null to
 * proceed. 404 rather than 403, for the same reason as the read filter: a 403
 * confirms the id exists.
 */
export async function denyForeignCustomerWrite(
  c: Context<Env>,
  customerId: string,
): Promise<Response | null> {
  const scope = await foreignCustomerIds(c);
  if (scope === null) return null; // unscoped role
  // Unassigned is public — a salesperson may work an unclaimed account. Only
  // someone else's is refused.
  if (!scope.denyAll && !scope.forbidden.has(String(customerId))) return null;
  return c.json({ success: false, error: "Not found" }, 404);
}

/**
 * The customer behind a record, by the record's id. Each entry answers
 * (id, customer_id); add the table here rather than writing a second lookup.
 */
const viaHeader = (items: string, header: string, fk: string) =>
  `SELECT i.id AS id, h.customer_id AS customer_id FROM ${items} i JOIN ${header} h ON h.id = i.${fk} WHERE i.id IN`;
const direct = (table: string, col = "customer_id") =>
  `SELECT id, ${col} AS customer_id FROM ${table} WHERE id IN`;

/** A lead's customer: the account made with it, or the one it was won as. */
export const LEAD_CUSTOMER_SQL = "COALESCE(customer_id, won_customer_id)";

const RECORD_CUSTOMER = {
  customer: direct("customers", "id"),
  sales_order: direct("sales_orders"),
  sales_order_line: viaHeader("sales_order_items", "sales_orders", "sales_order_id"),
  delivery_order: direct("delivery_orders"),
  delivery_order_line: viaHeader("delivery_order_items", "delivery_orders", "delivery_order_id"),
  delivery_return: direct("delivery_returns"),
  delivery_return_line: viaHeader("delivery_return_items", "delivery_returns", "delivery_return_id"),
  invoice: direct("invoices"),
  invoice_line: viaHeader("invoice_items", "invoices", "invoice_id"),
  service_case: direct("service_cases"),
  service_order: direct("service_orders"),
  consignment_note: direct("consignment_notes"),
  consignment_order: direct("consignment_orders"),
  production_order:
    `SELECT p.id AS id, COALESCE(s.customer_id, k.customer_id, v.customer_id) AS customer_id FROM production_orders p ` +
    `LEFT JOIN sales_orders s ON s.id = p.sales_order_id ` +
    `LEFT JOIN consignment_orders k ON k.id = p.consignment_order_id ` +
    `LEFT JOIN service_orders v ON v.id = p.service_order_id WHERE p.id IN`,
  job_card:
    `SELECT j.id AS id, COALESCE(s.customer_id, k.customer_id, v.customer_id) AS customer_id FROM job_cards j ` +
    `JOIN production_orders p ON p.id = j.production_order_id ` +
    `LEFT JOIN sales_orders s ON s.id = p.sales_order_id ` +
    `LEFT JOIN consignment_orders k ON k.id = p.consignment_order_id ` +
    `LEFT JOIN service_orders v ON v.id = p.service_order_id WHERE j.id IN`,
  customer_product: direct("customer_products"),
  customer_product_price:
    `SELECT r.id AS id, cp.customer_id AS customer_id FROM customer_product_prices r ` +
    `JOIN customer_products cp ON cp.id = r.customer_product_id WHERE r.id IN`,
  customer_contact: direct("customer_contacts"),
  customer_activity: direct("customer_activities"),
  sofa_combo: direct("sofa_combo_rules"),
  sales_lead: direct("sales_leads", LEAD_CUSTOMER_SQL),
} as const;

export type RecordKind = keyof typeof RECORD_CUSTOMER;

async function recordCustomers(
  c: Context<Env>,
  kind: RecordKind,
  ids: string[],
): Promise<Array<{ id: string; customerId: string | null }>> {
  const res = await c.var.DB.prepare(`${RECORD_CUSTOMER[kind]} (${ids.map(() => "?").join(", ")})`)
    .bind(...ids)
    .all<{ id: unknown; customerId?: string | null; customer_id?: string | null }>();
  return (res.results ?? []).map((r) => ({
    id: String(r.id),
    customerId: r.customerId ?? r.customer_id ?? null,
  }));
}

/** Of these records, the ids that belong to another salesperson's customer. */
export async function foreignRecordIds(
  c: Context<Env>,
  kind: RecordKind,
  ids: string[],
): Promise<Set<string>> {
  const scope = await foreignCustomerIds(c);
  if (scope === null || ids.length === 0) return new Set();
  if (scope.denyAll) return new Set(ids);
  if (scope.forbidden.size === 0) return new Set();
  const rows = await recordCustomers(c, kind, [...new Set(ids)]);
  return new Set(
    rows.filter((r) => r.customerId && scope.forbidden.has(String(r.customerId))).map((r) => r.id),
  );
}

/**
 * denyForeignCustomerWrite for a record id: 404 when the record belongs to
 * another salesperson's customer, else null (a missing record is left to the
 * handler's own answer). Serves reads as well as writes.
 */
export async function denyForeignRecord(
  c: Context<Env>,
  kind: RecordKind,
  id: string,
): Promise<Response | null> {
  if (!isCustomerScoped(c)) return null;
  const foreign = await foreignRecordIds(c, kind, [id]);
  return foreign.size ? c.json({ success: false, error: "Not found" }, 404) : null;
}

/**
 * The orders a delivery or consignment document is built from, named in its
 * body beside the customer: 404 when any belongs to another salesperson.
 */
export async function denyForeignSourceOrders(c: Context<Env>, body: unknown): Promise<Response | null> {
  if (!isCustomerScoped(c)) return null;
  const b = (body ?? {}) as Record<string, unknown>;
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  const named: Array<[RecordKind, unknown[]]> = [
    ["production_order", [...list(b.productionOrderIds), ...list(b.items).map((i) => (i as { productionOrderId?: unknown } | null)?.productionOrderId)]],
    ["sales_order", [b.salesOrderId]],
    ["consignment_order", [b.consignmentOrderId]],
  ];
  for (const [kind, values] of named) {
    const ids = values.filter((v): v is string => typeof v === "string" && v !== "");
    if ((await foreignRecordIds(c, kind, ids)).size > 0) return c.json({ success: false, error: "Not found" }, 404);
  }
  return null;
}

/**
 * For a change history: null when a scoped actor may read it, "foreign" when
 * the record is another salesperson's, "unknown" when the record cannot be
 * found (a deleted one can no longer be attributed, so it is not shown).
 */
export async function scopedRecordRefusal(
  c: Context<Env>,
  kind: RecordKind,
  id: string,
): Promise<"foreign" | "unknown" | null> {
  const scope = await foreignCustomerIds(c);
  if (scope === null) return null;
  if (scope.denyAll) return "foreign";
  const rows = await recordCustomers(c, kind, [id]);
  if (rows.length === 0) return "unknown";
  return rows.some((r) => r.customerId && scope.forbidden.has(String(r.customerId))) ? "foreign" : null;
}

/**
 * Which packing lists this actor must not see or touch.
 *
 * A packing list has no customer of its own: it groups delivery orders (or
 * consignment notes) for one truck run. It is someone else's when ANY member
 * belongs to a customer assigned to another salesperson, because its list row
 * sums that member's revenue and its detail prints that member's address and
 * contact. One mask per list, in the order given; all false for unscoped roles.
 */
export async function foreignPackingListMask(
  c: Context<Env>,
  memberTable: "delivery_orders" | "consignment_notes",
  orgId: string,
  lists: string[][],
): Promise<boolean[]> {
  const scope = await foreignCustomerIds(c);
  if (scope === null) return lists.map(() => false);
  if (scope.denyAll) return lists.map(() => true);
  const ids = [...new Set(lists.flat())];
  if (scope.forbidden.size === 0 || ids.length === 0) return lists.map(() => false);
  const res = await c.var.DB.prepare(
    `SELECT id, customerId FROM ${memberTable} WHERE id IN (${ids.map(() => "?").join(",")}) AND orgId = ?`,
  )
    .bind(...ids, orgId)
    .all<{ id: string; customerId?: string | null; customer_id?: string | null }>();
  const foreign = new Set(
    (res.results ?? [])
      .filter((r) => scope.forbidden.has(String(r.customerId ?? r.customer_id ?? "")))
      .map((r) => r.id),
  );
  return lists.map((members) => members.some((m) => foreign.has(m)));
}

/**
 * May this actor set / change a customer's salesperson?
 *
 * A scoped role may not — reassigning is how a salesperson would hand their
 * account to someone else, or quietly take one. That stays with the roles that
 * see the whole book.
 */
export function canAssignSalesperson(c: Context<Env>): boolean {
  const get = (c as unknown as { get: (k: string) => string | undefined }).get;
  const role = (get.call(c, "userRole") ?? "").toUpperCase();
  return !SCOPED_ROLES.has(role);
}

/**
 * The salesperson a NEW customer must be bound to.
 *
 * A scoped role always owns what it creates — the actor's own id, whatever the
 * body says. Without this the flow breaks in a way that looks like a bug rather
 * than a rule: a salesperson raises a Potential in the pipeline, the record is
 * saved with no owner, and the read filter hides it from them the instant it
 * exists. They would be watching their own work disappear.
 *
 * It also closes the other direction — a scoped role cannot create an account
 * already assigned to somebody else, which is the same reassignment
 * `canAssignSalesperson` blocks on update.
 *
 * Returns null for unscoped roles, meaning "use whatever the body sent".
 */
export function forcedSalespersonOnCreate(c: Context<Env>): string | null {
  const get = (c as unknown as { get: (k: string) => string | undefined }).get;
  const role = (get.call(c, "userRole") ?? "").toUpperCase();
  if (!SCOPED_ROLES.has(role)) return null;
  return get.call(c, "userId") ?? null;
}

/**
 * Document tables a write under each prefix acts on. The first path segment is
 * the document (its id, or for SO / CO / DO also its number); every "?" binds it.
 */
const byId = (table: string) => `SELECT customer_id FROM ${table} WHERE id = ?`;
const WRITE_SCOPED: Array<{ prefix: string; sql: string }> = [
  { prefix: "/api/sales-orders/", sql: "SELECT customer_id FROM sales_orders WHERE id = ? OR company_so_id ILIKE ?" },
  { prefix: "/api/delivery-orders/", sql: "SELECT customer_id FROM delivery_orders WHERE id = ? OR do_no ILIKE ?" },
  { prefix: "/api/customers/", sql: "SELECT id AS customer_id FROM customers WHERE id = ?" },
  { prefix: "/api/invoices/", sql: byId("invoices") },
  { prefix: "/api/service-cases/", sql: byId("service_cases") },
  { prefix: "/api/service-orders/", sql: byId("service_orders") },
  { prefix: "/api/delivery-returns/", sql: byId("delivery_returns") },
  // /api/consignments acts on consignment notes.
  { prefix: "/api/consignments/", sql: byId("consignment_notes") },
  { prefix: "/api/consignment-notes/", sql: byId("consignment_notes") },
  { prefix: "/api/consignment-orders/", sql: "SELECT customer_id FROM consignment_orders WHERE id = ? OR company_co_id ILIKE ?" },
  { prefix: "/api/production-orders/", sql: `SELECT customer_id FROM (${RECORD_CUSTOMER.production_order} (?)) po` },
];

/**
 * Record middleware: refuse a write on another salesperson's customer or
 * document, and a read UNDER one (`/:id/pod-photos`, `/:id/qr-token` …): those
 * answers name no customer, so the response filter cannot judge them. Owner 2026-08-04: "他只是不能操作其他人的顾客".
 *
 * Gated on the path like the read filter, so every `/:id/...` write under
 * these routes (PUT, DELETE, confirm, hub, dates, prices, POD photos …) is
 * covered without each handler remembering. A segment that is not a document
 * (`/batch-company`, `/check-customer-pos`) finds no row and passes through.
 * Creates carry their customer in the body and are checked in the handler.
 */
export async function customerScopeWriteGuard(
  c: Context<Env>,
  next: Next,
): Promise<Response | void> {
  if (!isCustomerScoped(c)) return next();
  const path = new URL(c.req.url).pathname;
  const hit = WRITE_SCOPED.find((w) => path.startsWith(w.prefix));
  const reading = c.req.method === "GET" || c.req.method === "HEAD";
  if (reading && !(hit && path.slice(hit.prefix.length).includes("/"))) return next();
  if (hit) {
    const raw = path.slice(hit.prefix.length).split("/")[0] ?? "";
    let key = raw;
    try {
      key = decodeURIComponent(raw);
    } catch {
      // A bad escape stays raw, as Hono keeps it; never a 500 from here.
    }
    if (key) {
      // Every match, not the first: an ILIKE key with % or _ can match several
      // documents, and the handler may pick a different one than we did.
      const res = await c.var.DB.prepare(hit.sql)
        .bind(...Array<string>(hit.sql.split("?").length - 1).fill(key))
        .all<{ customerId?: string | null; customer_id?: string | null }>();
      for (const row of res.results ?? []) {
        const cid = row.customerId ?? row.customer_id;
        if (!cid) continue;
        const deny = await denyForeignCustomerWrite(c, String(cid));
        if (deny) return deny;
      }
    }
  }
  return next();
}

/** For a job that runs over every customer's records: 403 for a scoped role. */
export function requireAllCustomers(c: Context<Env>): Response | null {
  return isCustomerScoped(c)
    ? c.json({ success: false, error: "This covers every customer. Ask the office to run it." }, 403)
    : null;
}
