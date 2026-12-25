// Who may read each list: the rights that open a screen showing it, on the
// computer or the phone. A new screen that reads one of these from another
// module adds that module here, or its users are refused.

export const CASH_FLOW_READ = ["cash-flow", "accounting"];

export const STOCK_VALUE_READ = ["stock-value", "grn"];

export const GOODS_IN_TRANSIT_READ = ["goods-in-transit", "purchase-orders"];

export const SUPPLIERS_READ = [
  "suppliers", "supplier-materials", "purchase-orders", "purchase-invoices", "grn",
  "purchase-returns", "inventory", "service-cases", "accounting", "payments",
];

export const PRICE_HISTORY_READ = ["price-history", ...SUPPLIERS_READ];

// "invoices": the phone dashboard's Operations view shows purchasing spend to
// its readers, and the invoice list exports supplier invoice lines.
export const PURCHASE_INVOICES_READ = [
  "purchase-invoices", "grn", "purchase-returns", "purchase-orders", "accounting",
  "payments", "invoices", "dashboard", "dashboard-experimental",
];

export const CUSTOMERS_READ = [
  "customers", "sales-orders", "delivery-orders", "delivery-returns", "invoices",
  "payments", "credit-notes", "debit-notes", "consignments", "consignment-notes",
  "sales-pipeline", "quotations", "service-cases", "service-orders",
  "production-orders", "products", "sofa-combos", "customer-products",
  "customer-hubs", "accounting", "forecasts",
];

export const WORKING_HOURS_READ = [
  "workers", "attendance", "payroll", "scheduling", "dashboard", "dashboard-experimental",
];

export const SUPPLIER_BANK_READ = ["suppliers", "accounting", "payments"];

export const CUSTOMER_BANK_READ = ["customers", "accounting", "payments"];

export const CUSTOMER_PRODUCTS_READ = [
  "customer-products", "customers", "sales-orders", "consignments", "products", "product-costing",
];

// The order form and the service screens pick a consignment order as a source.
export const CONSIGNMENT_ORDERS_READ = ["consignments", "sales-orders", "service-cases", "service-orders"];

// Who also sees what a consignment order is worth (so does product-pricing:read).
export const CONSIGNMENT_VALUES_READ = ["consignments", "sales-orders"];

export const DRIVERS_READ = [
  "drivers", "lorries", "delivery-orders", "consignment-notes", "service-cases",
];

export const TRIP_RATES_READ = ["drivers", "lorries", "delivery-orders", "consignment-notes"];

// The adjustment pages (computer and phone) and the service case that raised one.
export const STOCK_ADJUSTMENTS_READ = ["inventory", "stock-movements", "service-cases"];

// Who also sees what an adjustment was worth.
export const STOCK_ADJUSTMENT_VALUES_READ = ["inventory", "stock-movements"];

// Who sees a product's cost in the inventory list. Stock keepers are included
// because a stock entry they post starts from that cost.
export const STOCK_COST_READ = ["inventory", "product-costing", "cost-ledger"];

export const EQUIPMENT_READ = ["equipment", "maintenance-logs"];

// Who sees a fabric's price; the order forms only need codes and names.
export const FABRIC_PRICE_READ = ["fabrics", "inventory", "product-pricing", "purchase-orders"];

/** The same data with every money field (`...Sen`) left out, at any depth. */
export function withoutMoney<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => withoutMoney(v)) as T;
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([k]) => !/(Sen|_sen)$/.test(k))
      .map(([k, v]) => [k, withoutMoney(v)]),
  ) as T;
}
