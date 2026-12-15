// ---------------------------------------------------------------------------
// read-gates.ts — who may READ the finance, purchasing and HR endpoints that
// used to answer any logged-in account (HK-04, security audit 2026-12-15).
//
// Each list is "any of these, at read": the endpoint's own resource first,
// then every module whose screens fetch it (found by searching src/pages for
// the URL). A role holding none of them — HR reading the ledger, Sales reading
// supplier bank accounts, Warehouse reading purchase prices — gets a 403 that
// names the first resource. Used with requireAnyRead() in lib/rbac.ts.
//
// Adding a screen that reads one of these endpoints from another module? Add
// that module's resource here, or its users will see a 403.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// HK-04 review M2 (2026-12-16): the READ-ONLY kind of account.
//
// role_read_only is seeded with EVERY read permission (0045_rbac.sql), and its
// legacy default is `*:read`, so a READ_ONLY / STAFF / USER account used to pass
// every gate above. The modules below are the ones such an account must never
// read, whatever role_permissions or a blanket `*:read` says. This is the ONE
// list to edit to widen or narrow that — the owner's call.
//
//   • An endpoint whose OWN resource (first in its list) is here refuses a
//     READ_ONLY-kind account outright.
//   • For every other role, a resource here needs an EXPLICIT grant
//     ("accounting:read" / "accounting:*"); a blanket `*:read` does not count.
//   • Bank accounts (suppliers, customers) are never shown to a READ_ONLY-kind
//     account.
// ---------------------------------------------------------------------------

/**
 * Role texts treated as read-only accounts (STAFF / USER are mapped to
 * role_read_only by 0045). Any other role whose only reach is a blanket
 * `*:read` is treated the same way (lib/rbac.ts isReadOnlyKind).
 */
export const READ_ONLY_KIND_ROLES: ReadonlySet<string> = new Set(["READ_ONLY", "STAFF", "USER"]);

/** Modules a READ_ONLY-kind account never reads (finance, purchasing prices, payroll / HR). */
export const READ_ONLY_NEVER_READS: ReadonlySet<string> = new Set([
  // Finance
  "accounting",
  "payments",
  "cash-flow",
  "stock-value",
  "cost-ledger",
  "forecasts",
  // Purchasing prices
  "purchase-invoices",
  // Payroll / HR
  "payroll",
  "payslips",
  "attendance",
  "working-hour-entries",
  "worker-penalties",
]);

/** GET /api/cash-flow — ledger lines, bank accounts and transactions. */
export const CASH_FLOW_READ = ["cash-flow", "accounting"] as const;

/** GET /api/stock-value[/:id] — month-end stock valuation. */
export const STOCK_VALUE_READ = ["stock-value", "accounting", "cost-ledger"] as const;

/** GET /api/forecasts — sales forecasts (Finance → Forecasting). */
export const FORECASTS_READ = ["forecasts", "accounting"] as const;

/**
 * GET /api/purchase-invoices[/:id] — supplier invoices with prices. Read by
 * Procurement (PO, GRN, PI, returns), Accounting / Supplier Payments, and the
 * Purchasing + Costing dashboard panels.
 */
export const PURCHASE_INVOICES_READ = [
  "purchase-invoices",
  "purchase-orders",
  "grn",
  "purchase-returns",
  "accounting",
  "payments",
  "dashboard",
] as const;

/**
 * GET /api/suppliers[/:id] and /api/supplier-materials[/:id] — supplier
 * master + material prices. Read by Procurement, Accounting / Supplier
 * Payments, Inventory (RM → supplier) and Service Cases (supplier claims).
 */
export const SUPPLIERS_READ = [
  "suppliers",
  "supplier-materials",
  "purchase-orders",
  "purchase-invoices",
  "grn",
  "purchase-returns",
  "accounting",
  "payments",
  "inventory",
  "raw-materials",
  "service-cases",
] as const;

/**
 * Who sees a supplier's BANK ACCOUNT inside those payloads: the supplier
 * master itself and the people who pay suppliers. Everyone else in
 * SUPPLIERS_READ gets the row with bankAccount blanked.
 */
export const SUPPLIER_BANK_READ = ["suppliers", "accounting", "payments"] as const;

/**
 * Who sees a CUSTOMER's bank account (customers.ts): accounting, or whoever
 * may edit the customer master. Read with hasAnyGrant (an explicit grant, never
 * a READ_ONLY-kind account).
 */
export const CUSTOMER_BANK_READ = ["accounting", "payments"] as const;

/** GET /api/price-history — supplier price history (supplier detail page). */
export const PRICE_HISTORY_READ = [
  "price-history",
  "suppliers",
  "supplier-materials",
  "purchase-orders",
  "purchase-invoices",
] as const;

/** GET /api/goods-in-transit[/:id] — in-transit purchase shipments. */
export const GOODS_IN_TRANSIT_READ = ["goods-in-transit", "purchase-orders", "grn"] as const;

/**
 * GET /api/customers[/:id] — the customer master. Read by almost every
 * customer-facing module, so the list is long; what it keeps out is a role
 * with no customer-facing module at all (e.g. HR).
 */
export const CUSTOMERS_READ = [
  "customers",
  "sales-orders",
  "delivery-orders",
  "delivery-returns",
  "invoices",
  "payments",
  "credit-notes",
  "debit-notes",
  "consignments",
  "consignment-notes",
  "sales-pipeline",
  "quotations",
  "customer-hubs",
  "customer-products",
  "service-cases",
  "service-orders",
  "production-orders",
  "products",
  "sofa-combos",
  "accounting",
  "forecasts",
  "dashboard",
] as const;

/**
 * GET /api/working-hour-entries and /daily-breakdown — hours per worker per
 * day (the salary input). Employees / payroll screens only.
 */
export const WORKING_HOURS_READ = ["attendance", "workers", "payroll"] as const;

/**
 * GET /api/working-hour-entries/summary and /dept-category-summary — hours
 * rolled up per worker / department, read by the production dashboards
 * (efficiency) and Planning as well as Employees.
 */
export const WORKING_HOURS_SUMMARY_READ = [
  "attendance",
  "workers",
  "payroll",
  "scheduling",
  "production-orders",
  "dashboard",
] as const;
