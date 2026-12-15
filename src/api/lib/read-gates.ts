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
