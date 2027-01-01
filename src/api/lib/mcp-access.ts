// ---------------------------------------------------------------------------
// mcp-access.ts — what the MCP connector may read, for whom (docs/plans/mcp-connector.md).
//
// Owner 2026-11-25 「确保安全性问题，还有他们可以看到什么不会泄露吗？我担心是FE
// 而已」: some ERP pages hide a price or a cost in the BROWSER while the API still
// sends it. An AI reads the API, not the page — so the connector adds its own
// server-side locks on top of each route's own permission check:
//
//   1. MODULE GATE. Every readable path prefix maps to an RBAC resource; the
//      caller needs `<resource>:read` (or one of a list). A prefix not in the
//      map is not readable through the connector at all (fail closed), and the
//      BLOCKED list is never readable, not even by a Super Admin.
//   2. FIELD REDACTION. Cost, salary and price / revenue keys are removed from
//      every JSON reply unless the caller holds the matching permission —
//      whatever the route or the page does.
//   3. Read-only is enforced in auth-middleware.ts (an MCP token can only GET).
// ---------------------------------------------------------------------------

/** Never readable through the connector, for anyone (the reason for each: MCP_BLOCKED_REASONS). */
export const MCP_BLOCKED_PREFIXES = [
  "/api/auth",
  "/api/users",
  "/api/user-permissions",
  "/api/mcp",
  "/api/internal",
  "/api/public",
  "/api/content-reports",
  "/api/kept-items",
  "/api/worker-auth",
  "/api/worker",
  "/api/kv-config",
  "/api/admin",
  "/api/audit-events",
  "/api/push",
  "/api/sheets-sync",
  "/api/fe-rum",
  "/api/connect",
  "/api/assistant",
  "/api/import",
  "/api/doc-import",
  "/api/datagrid-layouts",
  "/api/presence",
  "/api/files",
];

/**
 * Why each blocked prefix stays closed (mcp-gaps 2026-12-16). A file is read
 * through get_file / get_document (the record it belongs to is read first),
 * the change journal through change_history.
 */
export const MCP_BLOCKED_REASONS: Record<(typeof MCP_BLOCKED_PREFIXES)[number], string> = {
  "/api/auth": "sign-in, passwords and sessions",
  "/api/users": "user accounts: one user's safe fields are read only for a user-admin change (userAdminBeforeRead); invite links and the full list never",
  "/api/user-permissions": "who may do what: one user's permissions are read only for a user-admin change (userAdminBeforeRead)",
  "/api/mcp": "the AI connector's own settings and sign-in",
  "/api/internal": "internal job (cron / service) routes",
  "/api/public": "no-login public pages and webhooks",
  "/api/content-reports": "reports about a message or a person: nothing to read; the management is told in Notifications",
  "/api/kept-items": "what arrived during a maintenance and waits for IT: no business data, only when and why",
  "/api/worker-auth": "worker phone app sign-in (PIN)",
  "/api/worker": "worker phone app (worker PIN token): the same data is read through the office modules",
  "/api/kv-config": "the generic settings store also holds the AI connector's own switches",
  "/api/admin": "IT maintenance and health tools (backfills, error logs), not business data",
  "/api/audit-events": "the change journal is read through change_history, document by document",
  "/api/push": "browser push subscriptions (device keys)",
  "/api/sheets-sync": "internal job (cron / service)",
  "/api/fe-rum": "browser performance telemetry",
  "/api/connect": "Houzs Connect checking a Hookka account (machine-to-machine)",
  "/api/assistant": "the ERP's own in-app AI assistant chat: the person's private chat history",
  "/api/import": "data import / repair script reports",
  "/api/doc-import": "data import / repair script",
  "/api/datagrid-layouts": "screen layout of an ERP grid: a display preference with no business data",
  "/api/presence": "a typing-presence signal (who has a record open)",
  "/api/files": "files are read through get_file / get_document, after the record they belong to",
};

/**
 * Readable path prefix → the resource(s) whose `read` opens it (any one).
 * Longest prefix wins. Keep in step with ALL_RESOURCES in role-policy.ts.
 */
export const MCP_PREFIX_RESOURCES: Record<string, string[]> = {
  // Sales & customers
  "/api/sales-orders": ["sales-orders"],
  "/api/delivery-orders": ["delivery-orders"],
  "/api/delivery-returns": ["delivery-returns"],
  "/api/packing-lists": ["delivery-orders"],
  "/api/invoices": ["invoices"],
  "/api/e-invoices": ["e-invoices"],
  "/api/credit-notes": ["credit-notes"],
  "/api/debit-notes": ["debit-notes"],
  "/api/payments": ["payments"],
  "/api/consignments": ["consignments"],
  "/api/consignment-orders": ["consignments"],
  "/api/consignment-notes": ["consignment-notes"],
  "/api/cn-packing-lists": ["consignment-notes"],
  "/api/customers": ["customers"],
  "/api/customer-hubs": ["customer-hubs"],
  "/api/customer-products": ["customer-products"],
  "/api/customer-crm": ["customers"],
  "/api/customer-quotation": ["quotations"],
  "/api/customer-maintenance": ["customers"],
  "/api/sales-leads": ["sales-pipeline"],
  "/api/promise-date": ["promise-date"],
  "/api/historical-sales": ["historical-sales"],
  "/api/price-history": ["price-history"],
  "/api/stock-allocations": ["sales-orders"],
  // Procurement
  "/api/purchase-orders": ["purchase-orders"],
  "/api/purchase-invoices": ["purchase-invoices"],
  "/api/purchase-returns": ["purchase-returns"],
  "/api/supplier-payments": ["payments"],
  "/api/suppliers": ["suppliers"],
  "/api/supplier-materials": ["supplier-materials"],
  "/api/supplier-scorecards": ["supplier-scorecards"],
  "/api/procurement-reports": ["purchase-orders"],
  "/api/grn": ["grn"],
  "/api/goods-in-transit": ["goods-in-transit"],
  "/api/three-way-match": ["three-way-match"],
  "/api/mrp": ["mrp"],
  // Production
  "/api/production-orders": ["production-orders"],
  "/api/production/order-lines": ["production-orders"],
  "/api/production-leadtimes": ["production-leadtimes"],
  "/api/production/leadtimes": ["production-leadtimes"],
  "/api/job-cards": ["job-cards"],
  "/api/scheduling": ["scheduling"],
  "/api/planning": ["scheduling", "production-orders"],
  "/api/bom": ["bom"],
  "/api/bom-master-templates": ["bom-master-templates"],
  "/api/component-boms": ["bom"],
  "/api/outsource-issues": ["outsource-issues"],
  "/api/outsource-piece": ["outsource-issues"],
  "/api/department-performance": ["production-orders"],
  "/api/wip-times": ["production-orders"],
  "/api/departments": ["departments"],
  "/api/cnc-templates": ["cnc-templates"],
  // Quality & service
  "/api/qc-inspections": ["qc-inspections"],
  "/api/qc-pending": ["qc-inspections"],
  "/api/qc-templates": ["qc-inspections"],
  "/api/service-cases": ["service-cases"],
  "/api/service-orders": ["service-orders"],
  // Warehouse & stock
  "/api/inventory": ["inventory"],
  "/api/raw-materials": ["raw-materials"],
  "/api/rm-batches": ["rm-batches"],
  "/api/fg-units": ["fg-units"],
  "/api/stock": ["inventory", "stock-movements"],
  "/api/stock-adjustments": ["stock-movements"],
  "/api/stock-count": ["inventory"],
  "/api/stock-accounts": ["stock-accounts"],
  "/api/stock-value": ["stock-value"],
  "/api/warehouse": ["warehouse"],
  "/api/fabric-tracking": ["fabric-tracking"],
  "/api/fabrics": ["fabrics"],
  // Finance
  "/api/accounting": ["accounting"],
  "/api/cost-ledger": ["cost-ledger"],
  "/api/cash-flow": ["cash-flow"],
  "/api/dashboard/finance": ["accounting"],
  "/api/fx": ["accounting"],
  "/api/forecasts": ["forecasts"],
  // Products
  "/api/products": ["products"],
  "/api/product-configs": ["product-configs"],
  // Same gate as the ERP route (routes/product-costing.ts requireCostingRead):
  // product-costing or cost-ledger read (owner 2026-11-26: the connector follows
  // the ERP's RBAC, and costing is locked to Admin / Finance / R&D).
  "/api/product-costing": ["product-costing", "cost-ledger"],
  "/api/sofa-combos": ["sofa-combos"],
  "/api/rd-projects": ["rd-projects"],
  // People
  "/api/workers": ["workers"],
  "/api/attendance": ["attendance"],
  "/api/working-hour-entries": ["workers", "attendance"],
  "/api/leaves": ["leaves"],
  "/api/payroll": ["payroll"],
  "/api/payslips": ["payslips"],
  "/api/pay-rules": ["payroll"],
  "/api/payroll-hour-deductions": ["payroll"],
  "/api/employee-advances": ["payroll"],
  "/api/worker-penalties": ["worker-penalties"],
  "/api/org-chart": ["workers"],
  // Fleet & equipment
  "/api/lorries": ["lorries"],
  "/api/drivers": ["drivers"],
  "/api/three-pl-vehicles": ["lorries"],
  "/api/three-pl-drivers": ["drivers"],
  "/api/three-pl-state-rates": ["lorries"],
  "/api/equipment": ["equipment"],
  "/api/maintenance-logs": ["maintenance-logs"],
  // Dashboards & reports
  "/api/dashboard/overview": ["dashboard", "dashboard-experimental"],
  "/api/dashboard/floor-live": ["dashboard", "dashboard-experimental", "production-orders"],
  "/api/reports": ["dashboard"],
  "/api/kpi": ["dashboard"],
  // Everyone
  "/api/announcements": ["announcements"],
  "/api/notifications": ["notifications"],
  "/api/search": ["sales-orders", "customers", "products", "production-orders", "purchase-orders"],
  "/api/organisations": ["organisations"],
  "/api/meetings": ["announcements"],
  // mcp-gaps 2026-12-16 — each route keeps its own permission check and scope;
  // these are the module gates on top (read through the app's routes, so the
  // #1768 read gates apply).
  "/api/agents": ["agent-console"],
  "/api/cnc-cut-list": ["production-orders"],
  "/api/cs-agent": ["sales-orders", "purchase-orders"],
  "/api/delivery-agent": ["delivery-orders"],
  "/api/dashboard/prototype": ["dashboard", "dashboard-experimental"],
  "/api/it-support": ["announcements"],
  "/api/mail-center": ["mail-center"],
  "/api/mdm": ["customers", "suppliers"],
  "/api/ocr-accuracy": ["sales-orders"],
  "/api/party-aliases": ["customers", "suppliers"],
  "/api/rd-team-members": ["rd-projects"],
  "/api/scan-po": ["purchase-orders"],
  "/api/scan-queue": ["purchase-orders"],
  "/api/maintenance-config": ["products"],
};

export type PathDecision =
  | { ok: true; path: string; resources: string[] }
  | { ok: false; reason: string };

/** Normalise and check a path the model asked for. Pure; no permission lookup. */
/**
 * The path the in-process request will actually route to must be the path that
 * was checked (security retest 2026-12-15: erp_get read the full user list).
 * Hono percent-DECODES the path before routing (`/api/%75sers` -> `/api/users`)
 * and the URL parser folds dot segments (`/x/%2e%2e/users` -> `/users`), so a
 * path is accepted only in one canonical spelling: no `%` at all, no `..` / `.`
 * segments or trailing dots, no `//`, backslash, `;`, whitespace, `#` or `?`, and
 * the URL parser must give back exactly the same pathname. Anything else is
 * refused, never "cleaned up" (Houzs ERP's MCP erp_get guard does the same).
 */
// ( and ) inside a segment: BOM template ids carry the product code, e.g. bom-tpl-1003-(K). Neither the URL
// parser nor Hono rewrites them, so the path checked is still the path routed.
const CANONICAL_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9_.()-]*$/;
export function isCanonicalApiPath(path: string): boolean {
  if (typeof path !== "string" || !path.startsWith("/api/") || path.length > 512) return false;
  if (/[%\\;#?\s]/.test(path) || path.includes("//")) return false;
  const segs = path.slice(1).split("/");
  for (const seg of segs) {
    if (!CANONICAL_SEGMENT.test(seg) || seg.endsWith(".")) return false;
  }
  try {
    return new URL(path, "https://mcp.invalid").pathname === path;
  } catch {
    return false;
  }
}

// A customer's own options and surcharges are kept under a key with a colon in it (BUG-2026-12-29-164448). Only this
// one shape: neither the URL parser nor Hono rewrites it, and classifyPath still refuses it, so erp_get cannot read it.
const CUSTOMER_OPTIONS_PATH = /^\/api\/kv-config\/variants-config:[A-Za-z0-9_-]+$/;

/** The same check for an inner request "path?query": the path part must be canonical; the query is left to URLSearchParams. */
export function isCanonicalInnerTarget(pathWithQuery: string): boolean {
  const s = String(pathWithQuery ?? "");
  const q = s.indexOf("?");
  const path = q === -1 ? s : s.slice(0, q);
  return isCanonicalApiPath(path) || CUSTOMER_OPTIONS_PATH.test(path);
}

/** Kept among the settings, which erp_get does not read; the AI asks for it under this plain name. */
export function namedRead(raw: string): { path: string; resources: string[] } | undefined {
  return String(raw).trim() === "/api/public-holidays" ? { path: "/api/kv-config/public_holidays", resources: ["workers"] } : undefined;
}

export function classifyPath(raw: string): PathDecision {
  let p = String(raw || "").trim();
  if (!p.startsWith("/")) p = "/" + p;
  if (!p.startsWith("/api/")) p = "/api" + p;
  if (!isCanonicalApiPath(p)) {
    return { ok: false, reason: "Invalid path. Give the plain path without a query string or encoded characters, e.g. /api/sales-orders" };
  }
  const lower = p.toLowerCase();
  for (const b of MCP_BLOCKED_PREFIXES) {
    if (lower === b || lower.startsWith(b + "/")) return { ok: false, reason: "This part of the system is not available to the AI connector." };
  }
  let best: string | null = null;
  for (const pre of Object.keys(MCP_PREFIX_RESOURCES)) {
    if ((lower === pre || lower.startsWith(pre + "/")) && (!best || pre.length > best.length)) best = pre;
  }
  if (!best) return { ok: false, reason: "Unknown module. Call list_modules to see what can be read." };
  // Exact case for the module part: routing is case-sensitive, the checks above are not.
  if (p.slice(0, best.length) !== best) return { ok: false, reason: "Unknown module. Call list_modules to see what can be read." };
  return { ok: true, path: p, resources: MCP_PREFIX_RESOURCES[best] };
}

/**
 * Fixed before-reads for user-management writes (#1764 follow-up). /api/users
 * and /api/user-permissions stay blocked for erp_get; a propose / approve of
 * PUT /api/users/:id or PUT /api/user-permissions/:userId may read exactly that
 * ONE record, and only these fields. GET /api/users/invites (plaintext invite
 * tokens), the user list and the permission catalog are never reachable here.
 */
const USER_READ_ID = /^[A-Za-z0-9_-]{1,80}$/;
const USER_NON_ID = new Set(["invites", "invite", "me", "catalog", "backfill-org-from-aliases"]);
export const USER_SAFE_FIELDS = ["id", "role", "isActive", "displayName", "department", "position", "reportsTo"];
export const USER_PERMISSION_FIELDS = ["userId", "role", "locked", "customized", "permissions"];
export function userAdminBeforeRead(path: string): { resources: string[]; fields: string[] } | null {
  const m = /^\/api\/(users|user-permissions)\/([^/?#]+)$/.exec(String(path || ""));
  if (!m || !USER_READ_ID.test(m[2]) || USER_NON_ID.has(m[2].toLowerCase())) return null;
  return { resources: ["users"], fields: m[1] === "users" ? USER_SAFE_FIELDS : USER_PERMISSION_FIELDS };
}

/** A reply's record (`data`, or the body) cut down to the named fields. */
export function pickSafeFields(body: unknown, fields: string[]): { success: true; data: Record<string, unknown> } {
  const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const rec = b.data && typeof b.data === "object" && !Array.isArray(b.data) ? (b.data as Record<string, unknown>) : b;
  return { success: true, data: Object.fromEntries(fields.filter((f) => f in rec).map((f) => [f, rec[f]])) };
}

// ── field redaction ─────────────────────────────────────────────────────────

/** A key family, the permissions that unlock it (any one), and its matcher. */
export const REDACTION_RULES: { family: string; unlock: string[]; test: (k: string) => boolean }[] = [
  {
    family: "salary",
    unlock: ["payroll:read", "payslips:read"],
    test: (k) => /(salary|wage|payroll|payslip|basicpay|basic_pay|allowance|epf|socso|\beis\b|_eis|eis_|otpay|ot_pay|hourlyrate|hourly_rate|dailyrate|daily_rate|monthlyrate|grosspay|gross_pay|netpay|net_pay|commission|bonus|incentive|deduction|advance)/i.test(k),
  },
  {
    family: "cost",
    unlock: ["cost-ledger:read", "accounting:read"],
    test: (k) => /(cost|cogs|landed|margin|markup|profit)/i.test(k),
  },
  {
    family: "price",
    unlock: ["product-pricing:read", "revenue-figures:read", "accounting:read"],
    test: (k) => /(price|revenue|amount|subtotal|grandtotal|grand_total|totalsen|total_sen|valuesen|value_sen|surcharge|discount|balance|outstanding|paid|payable|receivable|creditlimit|credit_limit|\bsen$|sen$|_rm$|rm$)/i.test(k),
  },
];

/**
 * Modules whose whole point is money: a reader of these sees their amounts
 * (the module gate already proved they may read them). Cost and salary rules
 * still apply inside them.
 */
export const PRICE_MODULE_RESOURCES = new Set([
  "sales-orders", "delivery-orders", "invoices", "e-invoices", "credit-notes", "debit-notes", "payments",
  "consignments", "consignment-notes", "quotations", "purchase-orders", "purchase-invoices", "purchase-returns",
  "accounting", "cash-flow", "cost-ledger", "price-history", "historical-sales", "supplier-materials",
  "three-way-match", "stock-value",
]);

/** Keys that hold a count or quantity, never an amount of money. */
export const QTY_KEY = /(qty|quantity|quantities|units|pcs|count)$/i;

export type Redactor = (v: unknown) => { value: unknown; removed: Set<string> };

/**
 * A redactor for one caller. `can(perm)` answers "resource:action".
 * `moduleResources` are the resources that opened this path.
 */
export function makeRedactor(can: (perm: string) => boolean, moduleResources: string[]): Redactor {
  const priceModule = moduleResources.some((r) => PRICE_MODULE_RESOURCES.has(r));
  const active = REDACTION_RULES.filter((rule) => {
    if (rule.family === "price" && priceModule) return false;
    // Inside the costing module a product-costing holder (R&D) sees the costs,
    // exactly as on the ERP page; selling prices stay with product-pricing.
    if (rule.family === "cost" && moduleResources.includes("product-costing") && can("product-costing:read")) return false;
    return !rule.unlock.some(can);
  });
  return (input: unknown) => {
    const removed = new Set<string>();
    const walk = (v: unknown, depth: number): unknown => {
      if (depth > 40) return null;
      if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
      if (v && typeof v === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
          // A key belongs to the FIRST family it matches (salary, then cost,
          // then price): "basicSalarySen" is salary, unlocked by payroll alone.
          // A quantity is never money: "balanceQty" / "outstandingQty" stay for
          // anyone who may read the module (owner 2026-11-26: a storekeeper sees
          // stock quantities, the amounts stay hidden).
          const fam = QTY_KEY.test(k) ? undefined : REDACTION_RULES.find((rule) => rule.test(k));
          if (fam && active.includes(fam)) {
            removed.add(fam.family);
            continue;
          }
          out[k] = walk(val, depth + 1);
        }
        return out;
      }
      return v;
    };
    return { value: walk(input, 0), removed };
  };
}

/** Readable modules, grouped, for the list_modules tool. */
export function moduleCatalog(): { prefix: string; resources: string[] }[] {
  return Object.entries(MCP_PREFIX_RESOURCES)
    .map(([prefix, resources]) => ({ prefix, resources }))
    .sort((a, b) => a.prefix.localeCompare(b.prefix));
}
