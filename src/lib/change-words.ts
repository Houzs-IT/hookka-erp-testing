// ---------------------------------------------------------------------------
// change-words.ts (pure) — one audit_events row as a sentence a person reads
// ("Siti changed the delivery order: Driver (empty) → Ali"), owner 2026-12-25.
// Dictionary-driven: per module a noun and the few fields worth naming. No raw
// code, database id or blob ever reaches the sentence. The field diff stays
// behind the expander on the screens that have one.
// ---------------------------------------------------------------------------
import { statusLabel } from "./status-labels";

export type ChangeWordsEvent = {
  resource?: string;
  action: string;
  before?: unknown;
  after?: unknown;
  actorUserName?: string | null;
  source?: string | null;
};

export type ChangeWordsOptions = {
  /** Page's own field names. */
  labels?: Record<string, string>;
  /** Fields this screen must not show at all (the phone: paid / balance). */
  hide?: ReadonlySet<string>;
};

type Obj = Record<string, unknown>;

const NOUN: Record<string, string> = {
  "sales-orders": "sales order",
  "delivery-orders": "delivery order",
  invoices: "invoice",
  "purchase-orders": "purchase order",
  grn: "goods received note",
  "purchase-invoices": "purchase invoice",
  "production-orders": "production order",
  "work-orders": "production order",
  "consignment-orders": "consignment order",
  "consignment-notes": "consignment note",
  "service-orders": "service order",
  "service-cases": "service case",
  customers: "customer",
  suppliers: "supplier",
  products: "product",
  "product-prices": "product price",
  "rd-projects": "project",
  workers: "employee",
  users: "user",
};

/** The fields a sentence names first, per module. */
const KEY_FIELDS: Record<string, string[]> = {
  "sales-orders": ["status", "totalSen", "customerName", "hookkaExpectedDD", "customerDeliveryDate", "deliveryDate", "holdReason"],
  "delivery-orders": ["status", "driverName", "deliveryDate", "remarks"],
  invoices: ["status", "totalSen", "paidAmount", "invoiceDate", "dueDate"],
  "purchase-orders": ["status", "totalSen", "expectedDate", "supplierName"],
  grn: ["status", "receiveDate", "totalSen"],
  "purchase-invoices": ["status", "totalSen", "dueDate"],
  "production-orders": ["status", "dueDate", "targetEndDate", "quantity"],
  "work-orders": ["dueDate", "qty", "status"],
  customers: ["name", "creditTerms", "creditLimitSen", "phone", "email"],
  suppliers: ["name", "status", "paymentTerms", "phone", "email"],
  products: ["name", "status", "costPriceSen", "basePriceSen"],
};

const VERB: Record<string, string> = {
  create: "created",
  update: "changed",
  delete: "deleted",
  confirm: "confirmed",
  cancel: "cancelled",
  void: "voided",
  unvoid: "restored",
  approve: "approved",
  reject: "rejected",
  submit: "submitted",
  post: "posted",
  unpost: "unposted",
  restore: "restored",
  reopen: "re-opened",
  scan: "scanned",
  send: "sent",
  complete: "completed pieces on",
  reduce: "reduced the quantity on",
  "due-date": "changed the production date of",
  "hub-change": "changed the delivery hub of",
  "dates-change": "changed the dates of",
  "fabric-change": "changed the fabric on",
  "price-change": "changed prices on",
  "specials-change": "changed the special order on",
  "customer-change": "changed the customer of",
  "set-invoice-date": "changed the invoice date of",
  "set-received-date": "changed the received date of",
  restate: "corrected",
  hold: "put on hold",
  resume: "resumed",
  publish: "published",
};

const LABEL: Record<string, string> = {
  companySOId: "SO number",
  customerName: "Customer",
  supplierName: "Supplier",
  totalSen: "Total",
  hookkaExpectedDD: "Hookka expected date",
  customerDeliveryDate: "Customer delivery date",
  driverName: "Driver",
  paidAmount: "Paid",
  qty: "Quantity",
  dueDate: "Due date",
  creditLimitSen: "Credit limit",
};

/** Amounts stored in sen under a name that does not say so. */
const SEN_FIELDS = new Set(["paidAmount", "unitPrice", "totalBudget", "totalAmount", "actualCost"]);
/** "customs_duty_sen" and "unitPriceSen" without the unit: the value beside them is in ringgit. */
export const withoutSen = (name: string) => name.replace(/(_sen|Sen)$/, "");
const lastPart = (key: string) => key.slice(key.lastIndexOf(".") + 1);

/**
 * An amount stored in sen as "RM 1,452.00"; null for any other field. A unit price
 * may carry part of a sen, so as many decimals as it needs ("RM 1.625"). A foreign
 * currency amount gets no RM.
 */
export function amountWords(key: string, v: unknown): string | null {
  const field = lastPart(key);
  if (empty(v) || typeof v === "object" || !(withoutSen(field) !== field || SEN_FIELDS.has(field)) || !Number.isFinite(Number(v))) return null;
  const figure = (Number(v) / 100).toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
  return /foreign/i.test(field) ? figure : `RM ${figure}`;
}

const NUMBER_KEYS = ["companySOId", "doNo", "invoiceNo", "poNo", "grnNumber", "piNo", "orderNo", "noteNumber", "code", "name"];

const NEVER = new Set([
  "id", "orgId", "createdAt", "updatedAt", "createdBy", "updatedBy", "syncedAt", "lastSyncedAt", "lastModifiedAt",
  "version", "revision", "etag", "overdue", "caseid", "r2Key", "sizeBytes",
  "via", "confirmationId", "tool", "calls", "approvedInApp",
]);

const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const empty = (v: unknown) => v === null || v === undefined || v === "";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const words = (raw: string) =>
  raw.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase();
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** A stored code as words: "purchase-orders" reads "Purchase orders". */
export const inWords = (raw: string): string => capital(words(raw.replace(/\./g, " ")));

export function labelOf(key: string, labels?: Record<string, string>): string {
  if (labels?.[key]) return labels[key];
  if (LABEL[key]) return LABEL[key];
  // An order line keeps its product code: "Line 1 5531-2A.unitPriceSen" reads "Line 1 5531-2A unit price".
  if (/^Line \S/.test(key) && key.includes(".")) return `${key.slice(0, key.lastIndexOf("."))} ${words(withoutSen(lastPart(key)))}`;
  // "FAB_CUT.status" (a child row's field) reads "Fab cut status".
  return capital(words(withoutSen(key).replace(/\./g, " ")));
}

const STATUS_KIND: Record<string, string> = {
  "sales-orders": "so",
  "delivery-orders": "delivery",
  invoices: "invoice",
  "purchase-invoices": "pi",
};

/** A value in words, or null when it cannot be shown (rows, blobs, ids). */
function valueOf(resource: string, key: string, v: unknown): string | null {
  if (empty(v)) return "(empty)";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  const amount = amountWords(key, v);
  if (amount) return amount;
  if (typeof v === "number") return String(v);
  if (typeof v !== "string") return null;
  if (v.startsWith("data:") || /^\[(photo|\d+ characters)\]/.test(v) || (v.length > 64 && !/\s/.test(v))) return null;
  if (/^[a-z]{2,6}-[0-9a-f]{8}/i.test(v)) return null;
  const d = /^(\d{4})-(\d{2})-(\d{2})($|[T ])/.exec(v);
  if (d) {
    // A stored time is UTC; show the Malaysia day.
    const t = d[4] ? Date.parse(v.replace(" ", "T")) : NaN;
    const day = Number.isFinite(t) ? new Date(t + 8 * 3600_000).toISOString().slice(0, 10) : v.slice(0, 10);
    const [y, m, dd] = day.split("-").map(Number);
    return `${dd} ${MONTHS[m - 1] ?? m} ${y}`;
  }
  if (/status$/i.test(key)) return statusLabel(STATUS_KIND[resource] ?? null, v);
  if (/^[A-Z0-9]+(_[A-Z0-9]+)+$/.test(v)) return statusLabel(null, v);
  return v.length > 60 ? `${v.slice(0, 60)}…` : v;
}

const isIdKey = (k: string) => /(^|[a-z0-9_])(Id|Ids|_id)$/.test(k) && k !== "companySOId" && k !== "customerPOId";

export function sentenceOf(event: ChangeWordsEvent, options: ChangeWordsOptions = {}): string {
  const resource = event.resource ?? "";
  const action = (event.action || "").toLowerCase();
  const before = isObj(event.before) ? event.before : null;
  const after = isObj(event.after) ? event.after : null;
  const who = event.actorUserName || (event.source === "cron" || event.source === "system" ? "System" : "Someone");
  const noun = `the ${NOUN[resource] ?? "record"}`;
  const verb = VERB[action] ?? (action ? `recorded "${words(action)}" on` : "changed");

  const source = after ?? before ?? {};
  const numberKey = NUMBER_KEYS.find((k) => typeof source[k] === "string" && source[k]);
  // In an update only changed fields are kept, so a number there is a change, not the name.
  const number = action !== "update" && numberKey ? ` ${String(source[numberKey])}` : "";
  const head = `${who} ${verb} ${noun}${number}`;
  if (action === "create" || action === "delete") return head;

  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])].filter((k) => {
    if (NEVER.has(k) || isIdKey(k) || options.hide?.has(k)) return false;
    if (empty(before?.[k]) && empty(after?.[k])) return false;
    if (before && after && !(k in after)) return false;
    if (!before && k === numberKey) return false;
    return JSON.stringify(before?.[k]) !== JSON.stringify(after?.[k]);
  });
  const order = KEY_FIELDS[resource] ?? ["status"];
  const rank = (k: string) => (order.indexOf(k) < 0 ? order.length : order.indexOf(k));
  keys.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));

  const parts = keys.slice(0, 3).map((k) => {
    const label = labelOf(k, options.labels);
    const to = valueOf(resource, k, after?.[k]);
    if (to === null) return `${label} changed`;
    if (!before) return `${label} ${to}`;
    const from = valueOf(resource, k, before[k]);
    return from === null ? `${label} changed to ${to}` : `${label} ${from} → ${to}`;
  });
  if (!parts.length) return head;
  const more = keys.length > 3 ? ` (and ${keys.length - 3} more)` : "";
  return `${head}: ${parts.join("; ")}${more}`;
}
