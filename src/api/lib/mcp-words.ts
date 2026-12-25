// The ONE place where what the AI connector shows a person is put into words:
// field codes into screen labels, stored values into the way the screens write
// them, addresses / permission keys / status codes out of sentences. Display
// only — the stored proposal, the audit log and the fields the AI reads keep
// their codes.

import { areaWords, codeSentence, permissionWords } from "../../lib/error-words";

export { areaWords, permissionWords };

type Obj = Record<string, unknown>;

/** module → what one record of it is called. */
const NOUNS: Record<string, string> = {
  accounting: "accounting entry", admin: "admin setting", agents: "agent setting", announcements: "announcement", attendance: "attendance record",
  bom: "BOM", "bom-master-templates": "BOM template", "cash-flow": "cash flow entry", "cn-packing-lists": "consignment packing list",
  "cnc-cut-list": "CNC cut list", "cnc-templates": "CNC template", "component-boms": "component BOM", "consignment-notes": "consignment note",
  "consignment-orders": "consignment order", consignments: "consignment", "credit-notes": "credit note", "customer-crm": "customer follow-up",
  "customer-maintenance": "customer setup", "customer-products": "customer price", customers: "customer", dashboard: "dashboard setting",
  "debit-notes": "debit note", "delivery-agent": "delivery agent setting", "delivery-orders": "delivery order", "delivery-returns": "delivery return",
  departments: "department", "doc-import": "document import", drivers: "driver", "e-invoices": "e-invoice", "employee-advances": "employee advance",
  equipment: "equipment", "fabric-tracking": "fabric tracking record", fabrics: "fabric", "fg-units": "finished goods unit", files: "file",
  forecasts: "forecast", fx: "exchange rate", "goods-in-transit": "goods in transit record", grn: "goods receipt", inventory: "inventory record",
  invoices: "invoice", "it-support": "IT request", kpi: "KPI setting", "kv-config": "setting", leaves: "leave application", lorries: "lorry",
  "mail-center": "mail", "maintenance-config": "maintenance setup", "maintenance-logs": "maintenance record", mdm: "master data record",
  meetings: "meeting", mrp: "MRP record", notifications: "notification", "org-chart": "org chart", organisations: "company",
  "outsource-issues": "outsource work", "outsource-piece": "outsource piece", "packing-lists": "packing list", "party-aliases": "supplier or customer alias",
  "pay-rules": "pay rule", payments: "payment", payroll: "payroll", "payroll-hour-deductions": "payroll hour deduction", payslips: "payslip",
  planning: "planning record", "price-history": "price history", "product-costing": "product costing", "production-folders": "production folder",
  "production-leadtimes": "production lead time", "production-orders": "production order", production: "production record", products: "product",
  "purchase-invoices": "purchase invoice", "purchase-orders": "purchase order", "purchase-returns": "purchase return",
  "qc-inspections": "QC inspection", "qc-pending": "pending QC item", "qc-templates": "QC template", "raw-materials": "raw material",
  "rd-projects": "R&D project", "rd-team-members": "R&D team member", reports: "report", "sales-leads": "sales lead", "sales-orders": "sales order",
  "scan-finance": "scanned finance document", "scan-po": "scanned customer PO", "scan-queue": "scan", "scan-supplier": "scanned supplier document",
  scheduling: "schedule", "service-cases": "service case", "service-orders": "service order", "sofa-combos": "sofa combo",
  "stock-adjustments": "stock adjustment", "stock-allocations": "stock allocation", "stock-count": "stock take", "stock-value": "stock value",
  "supplier-materials": "supplier material", "supplier-payments": "supplier payment", suppliers: "supplier", "three-pl-drivers": "3PL driver",
  "three-pl-state-rates": "3PL state rate", "three-pl-vehicles": "3PL vehicle", "three-way-match": "three-way match",
  "user-permissions": "user permission", users: "user", warehouse: "warehouse record", "wip-times": "WIP time", "worker-penalties": "worker penalty",
  workers: "worker", "working-hour-entries": "working hours entry",
};
export const nounOf = (module: string): string => NOUNS[module] ?? areaWords(module).toLowerCase();

const VERBS = /^(approve|reject|confirm|cancel|void|post|unpost|send|resend|issue|complete|reopen|close|submit|check|accept|decline|apply|restore|dispose|receive|convert|duplicate|copy|regenerate|recalculate|reconcile|match|unmatch|release|hold|unhold|lock|unlock|publish|archive|activate|deactivate|disable|enable|pause|resume|start|stop|import|export|allocate|transfer|retry|run|sync|move|split|merge|assign|revert|mark)(-.*)?$/;

/** "Approve worker penalty PEN-1", "Change the dates of sales order SO-1", "New supplier Nova". */
export function actionHeadline(method: string, routePath: string, module: string, who: string, label?: string): string {
  const parts = routePath.replace(/^\/api\//, "").split("/").slice(1).filter((x) => x && !x.startsWith(":"));
  const tail = parts.map((x) => x.replace(/-/g, " ")).join(" ");
  const last = parts[parts.length - 1] ?? "";
  // A route with its own name (a setting) is called by it.
  if (label) return `Change ${label}`;
  const thing = `${nounOf(module)}${who ? ` ${who}` : ""}`;
  if (!tail) return method === "POST" && !routePath.includes(":") ? `New ${thing}` : `Change ${thing}`;
  if (VERBS.test(last)) {
    const [verb, ...rest] = tail.split(" ").length > 1 && parts.length === 1 ? tail.split(" ") : [last.replace(/-/g, " ")];
    const before = parts.slice(0, -1).join(" ").replace(/-/g, " ");
    const Verb = verb.charAt(0).toUpperCase() + verb.slice(1);
    return `${Verb}${rest.length ? ` ${rest.join(" ")}:` : ""}${before ? ` the ${before} of` : ""} ${thing}`;
  }
  return method === "POST" ? `New ${tail} for ${thing}` : `Change the ${tail} of ${thing}`;
}

// ── what else happens by itself ─────────────────────────────────────────────

/** Said on the card for a change that does more than the fields it lists. */
export const ALSO_HAPPENS: Record<string, string> = {
  "PUT /api/workers/:id": "This month's unapproved payslips and piece records are worked out again. A worker who is switched off is signed out on their phone.",
  "POST /api/workers": "This month's unapproved payslips and piece records are worked out again.",
  "POST /api/payslips": "This period's unapproved payslips and piece records are worked out again. Approved payslips stay as they are.",
  "PUT /api/attendance/:id/times": "Hours, overtime and the short-hour deduction are worked out again from these times.",
  "POST /api/attendance/punch": "Hours and the short-hour deduction are worked out from these times.",
  "POST /api/payroll-hour-deductions": "The period's hour deductions are worked out again.",
  "POST /api/payroll-hour-deductions/auto-from-punch": "The period's hour deductions are worked out again.",
  "POST /api/payroll-hour-deductions/settle-period": "The period's hour deductions are worked out again.",
  "PUT /api/sales-orders/:id": "Production orders, job cards and finished-goods labels of a changed line are made again.",
  "PUT /api/consignment-orders/:id": "Production orders, job cards and finished-goods labels of a changed line are made again.",
  "PUT /api/delivery-orders/:id": "Proof-of-delivery photos used on this delivery order are cleared, and so are the rack slots its stock leaves.",
  "POST /api/delivery-orders/packing-list-first": "Draft delivery orders are made. If one step fails, the ones just made are removed again.",
  "POST /api/grn/:id/cancel": "The raw material received on it is taken back out of stock.",
  "POST /api/accounting/purchase-credit-notes/:id/void": "The amounts it knocked off are put back.",
  "POST /api/supplier-payments/:paymentNo/lifecycle": "Trade finance repayment figures are worked out again. The payment itself stays.",
  "POST /api/supplier-payments/:paymentNo/void": "Trade finance repayment figures are worked out again. The payment itself stays.",
  "POST /api/accounting/payment-vouchers/:id/lifecycle": "Trade finance repayment figures are worked out again. The payment itself stays.",
  "POST /api/payments/:id/restate": "Money moves between invoices: an invoice left off the list loses its share.",
  "POST /api/service-orders/:id/returns/:rid/scrap": "The returned item is written off stock.",
  "POST /api/announcements": "Everyone it is addressed to receives it.",
  "POST /api/users": "The person is emailed a link to set their password.",
  "POST /api/users/invite": "The invite email is sent to that address.",
  "PUT /api/kv-config/settings-company-hookka": "These details are printed on every invoice and payment voucher.",
  "PUT /api/kv-config/settings-company-ohana": "These details are printed on every invoice and payment voucher.",
  "POST /api/organisations": "These details are printed on every document.",
  "PATCH /api/organisations/:id": "These details are printed on every document.",
  "POST /api/production-orders/packing-rack-tokens": "Anyone who has one of the rack QR links can write rack numbers.",
  "POST /api/meetings/links": "A booking link for staff of the group companies is made.",
  "POST /api/mail-center/access": "Whoever can read the mailbox can also receive password-reset emails sent to it.",
  "POST /api/mail-center/addresses": "Whoever can read the mailbox can also receive password-reset emails sent to it.",
  "PATCH /api/mail-center/addresses/:id": "Whoever can read the mailbox can also receive password-reset emails sent to it.",
  "PUT /api/mail-center/scope-level": "Whoever can read a mailbox can also receive password-reset emails sent to it.",
};

// ── field labels ────────────────────────────────────────────────────────────

/** Labels the screens use, for the codes a plain split would get wrong. */
const FIELDS: Record<string, string> = {
  basePriceSen: "Unit price", price1Sen: "Price 1", unitPriceSen: "Unit price", totalSen: "Total", lineTotalSen: "Line total",
  effectiveFrom: "Starts from", effectiveTo: "Ends on", seatHeightPrices: "Seat height prices", seatHeightPricesMode: "How the prices are saved",
  pricesByHeight: "Prices by seat height", wipComponents: "WIP parts", l1Processes: "Processes", l1Materials: "Materials",
  distributedAt: "Sent to production", pic1Id: "PIC 1", pic2Id: "PIC 2", customerDeliveryDate: "Customer delivery date",
  hookkaExpectedDD: "Hookka delivery date", hookkaDDBuffer: "Hookka delivery date buffer", paymentTerms: "Payment terms", isActive: "Active",
  poNo: "PO number", doNo: "DO number", caseNo: "Case number", grnNo: "GRN number", invoiceNo: "Invoice number", piNo: "Purchase invoice number",
  empNo: "Employee number", basicSalarySen: "Basic salary", departmentId: "Department", departmentCode: "Department", departmentCodes: "Departments",
  customerId: "Customer", supplierId: "Supplier", workerId: "Worker", productId: "Product", hubId: "Delivery hub", deliveryHubId: "Delivery hub",
  userId: "User", assignedUserId: "Assigned to", driverId: "Driver", lorryId: "Lorry", vehicleId: "Vehicle", providerId: "Transporter",
  targetEndDate: "Target end date", dueDate: "Due date", completedDate: "Completed date", jobCardId: "Job card", rackingNumber: "Rack number",
  qty: "Quantity", qtyDelta: "Quantity change", uomCount: "UOM count", baseUOM: "Base UOM", tinNumber: "TIN number", ssmNo: "SSM number",
  sstRegNo: "SST registration number", msicCode: "MSIC code", tf: "Transport fee", moq: "Minimum order quantity", otMultiplier: "OT multiplier",
  pcbEnabled: "PCB deducted", epfEnabled: "EPF deducted", socsoEnabled: "SOCSO deducted", eisEnabled: "EIS deducted", icNumber: "IC number",
  approvedHours: "Approved hours", rejectReason: "Reason for rejecting", approvalStatus: "Approval", approvalState: "Approval",
  approvedMinutes: "Approved minutes", expectedDate: "Expected date", notes: "Notes", code: "Code", name: "Name", status: "Status",
};

const ABBREVIATIONS: Record<string, string> = {
  po: "PO", so: "SO", do: "DO", grn: "GRN", pi: "PI", pv: "PV", cn: "CN", dn: "DN", bom: "BOM", wip: "WIP", fg: "FG", rm: "RM", qc: "QC",
  sku: "SKU", uom: "UOM", tin: "TIN", ssm: "SSM", sst: "SST", msic: "MSIC", ic: "IC", epf: "EPF", pcb: "PCB", eis: "EIS", socso: "SOCSO",
  ot: "OT", pic: "PIC", dd: "delivery date", id: "", ids: "", qty: "quantity", amt: "amount", ref: "reference", url: "link", html: "formatted text",
  fx: "exchange", coa: "chart of accounts", gl: "GL", ar: "receivable", ap: "payable", oem: "OEM", co: "CO", hrms: "HRMS",
};

/** One key → its label: "unitPriceSen" → "Unit price", "supplier_do_no" → "Supplier DO no". */
export function keyWords(key: string): string {
  const k = String(key);
  if (FIELDS[k]) return FIELDS[k];
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(k)) return k;
  const words = k
    .replace(/Sen$/, "")
    .replace(/_sen$/i, "")
    .replace(/_/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(" ")
    .filter(Boolean)
    .map((w) => ABBREVIATIONS[w.toLowerCase()] ?? (/^[A-Z0-9]{2,}$/.test(w) ? w : w.toLowerCase()))
    .filter(Boolean)
    .join(" ");
  const out = words || k;
  return out.charAt(0).toUpperCase() + out.slice(1);
}

/** A whole label of a line, parts joined by "›": keys become words, record codes stay. */
export function fieldWords(label: string): string {
  return String(label)
    .split(" › ")
    .map((part) =>
      /^[a-z][A-Za-z0-9_]*$/.test(part)
        ? keyWords(part)
        : // "line 1 BF-1 basePriceSen", "UPHOLSTERY due date"
          part
            .replace(/\b[a-z][a-z0-9]*(?:[A-Z_][A-Za-z0-9]*)+\b/g, (w) => keyWords(w))
            .replace(/^(FAB_CUT|FAB_SEW|FOAM_CUTTING|FOAM_BONDING|FOAM|FIBRE|WOOD_CUT|FRAMING|WEBBING|UPHOLSTERY|PACKING)(?= )/, (w) => codeWords(w))
            .replace(/^[a-z]/, (ch) => ch.toUpperCase()),
    )
    .join(" › ");
}

// ── values ──────────────────────────────────────────────────────────────────

/** "IN_PROGRESS" → "In progress". */
export const codeWords = (v: string): string => {
  const t = v.replace(/_/g, " ").toLowerCase();
  return t.charAt(0).toUpperCase() + t.slice(1);
};

/** "ID ending 4f9a2c": the last resort for a record with no number and no name. */
export const shortId = (id: string): string => `ID ending ${id.replace(/[^A-Za-z0-9]/g, "").slice(-6)}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PREFIXED_ID = /^[a-z]{1,8}[-_][0-9a-z-]*\d[0-9a-z-]*$/;
export const isRecordId = (v: string): boolean => UUID.test(v) || PREFIXED_ID.test(v);
export const ID_KEY = /(?:Id|Ids|_id|_ids)$|^id$/;

const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;
const STAMP = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;
/** dd/mm/yyyy, as the screens write dates; a time stamp in Malaysia time with the hour. */
export function dateWords(v: string): string {
  const d = YMD.exec(v);
  if (d) return `${d[3]}/${d[2]}/${d[1]}`;
  if (!STAMP.test(v)) return v;
  const zoned = /(Z|[+-]\d{2}:?\d{2})$/.test(v);
  const t = Date.parse(zoned ? v.replace(" ", "T") : `${v.replace(" ", "T")}Z`);
  if (Number.isNaN(t)) return v;
  const iso = new Date(zoned ? t + 8 * 3600_000 : t).toISOString();
  return `${dateWords(iso.slice(0, 10))} ${iso.slice(11, 16)}`;
}

export const money = (sen: number): string => `RM ${(sen / 100).toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const CODE_KEY = /(status|state|type|kind|priority|method|mode|action|unit|category|tier|stage|role|result|source|level|approval|condition|result)$/i;
const CODE = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** {"24": 210000, "26": …}: sen per seat height (sofa combos). */
const heightMap = (v: unknown): v is Record<string, number> => isObj(v) && Object.keys(v).length > 0 && Object.entries(v).every(([k, x]) => /^\d{2,3}$/.test(k) && typeof x === "number");

/** A stored value as a person reads it. Lists and objects are spelled out, nothing is left out. */
export function valueWords(key: string, v: unknown, names: Record<string, string> = {}, depth = 0): string {
  if (v === null || v === "" || (Array.isArray(v) && !v.length) || (isObj(v) && !Object.keys(v).length)) return "(empty)";
  if (v === undefined) return "(empty)";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  const bare = key.split(" › ").pop() ?? key;
  if (typeof v === "number") return /Sen$|_sen$/i.test(bare) ? money(v) : /^(is|has)[A-Z_]|Enabled$/.test(bare) && (v === 0 || v === 1) ? (v ? "Yes" : "No") : String(v);
  if (typeof v === "string") {
    if (names[v]) return names[v];
    if (ID_KEY.test(bare) && isRecordId(v)) return shortId(v);
    if (UUID.test(v)) return shortId(v);
    if (/permission/i.test(bare) && /^[a-z][a-z0-9-]*:[a-z-]+$/.test(v)) return permissionWords(v);
    if (CODE.test(v) && (CODE_KEY.test(bare) || v.includes("_"))) return codeWords(v);
    return dateWords(v);
  }
  if (depth > 6) return "…";
  if (heightMap(v) && /price/i.test(bare)) return Object.entries(v).map(([h, sen]) => `${h}" ${money(sen)}`).join(", ");
  if (Array.isArray(v)) {
    const parts = v.map((x) => valueWords(key, x, names, depth + 1));
    return v.some(isObj) ? parts.map((p, i) => `${i + 1}) ${p}`).join(" | ") : parts.join(", ");
  }
  const o = v as Obj;
  if (typeof o.height === "string" && typeof o.priceSen === "number")
    return `${o.height}" ${money(o.priceSen)}${typeof o.tier === "string" ? ` (${codeWords(o.tier).toLowerCase()})` : ""}`;
  return Object.entries(o)
    .map(([k, x]) => `${keyWords(k)}: ${valueWords(k, x, names, depth + 1)}`)
    .join("; ");
}

// ── our own sentences ───────────────────────────────────────────────────────

const STATUS_CODES = "SUBMITTED|CONFIRMED|DRAFT|PENDING|COMPLETED|CANCELLED|PAUSED|WAITING|APPROVED|REJECTED|DELIVERED|INVOICED|PREPARED|CHECKED|POTENTIAL|TRANSFERRED|BLOCKED|DISPATCHED|SIGNED|LOADED|RECEIVED|ACTIVE|INACTIVE|RESIGNED|GENERAL|OPEN|CLOSED";
const STATUS_WORD = new RegExp(`\\b(${STATUS_CODES}|[A-Z]{2,}(?:_[A-Z0-9]+)+)\\b`, "g");

/**
 * A sentence the connector wrote itself (a title, note, warning, refusal or
 * result), without addresses, status numbers, codes or field keys. A whole
 * answer that is only a code becomes a sentence.
 */
export function plainText(text: string): string {
  const code = codeSentence(String(text));
  if (code) return code;
  return String(text)
    .replace(/\b(GET|POST|PUT|PATCH|DELETE)\s+\/api\/[^\s,;)"]*[^\s,;).:"]/g, "this action")
    .replace(/\/api\/[^\s,;)"]*[^\s,;).:"]/g, "that address")
    .replace(/\s*\((?:owner|review)[^()]*\)/g, "")
    .replace(/\s*\(HTTP \d{3}\)/g, "")
    .replace(/\bHTTP \d{3}\b/g, "the system could not answer")
    .replace(/\b[a-z][a-z0-9-]*:(read|create|update|delete|approve|post|check)\b(\s+or\s+[a-z][a-z0-9-]*:[a-z]+)*/g, (m) => permissionWords(m))
    .replace(/\b\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?(?![\w-])/g, (m) => dateWords(m))
    .replace(STATUS_WORD, (m) => codeWords(m))
    .replace(/\bThe ERP\b/g, "Hookka")
    .replace(/\bthe ERP's\b/g, "Hookka's")
    .replace(/\bthe ERP\b/g, "Hookka")
    .replace(/"([a-z][A-Za-z0-9]*[A-Z_][A-Za-z0-9_]*)((?:\[[^\]"]*\]|\.[A-Za-z0-9_]+)*)"/g, (_m, k: string, rest: string) => `"${keyWords(k)}${rest.replace(/\.([A-Za-z0-9_]+)/g, (_x, p: string) => ` › ${keyWords(p)}`)}"`)
    .replace(/"([a-z][A-Za-z0-9_]*)"(?= (would|holds|mixes|has|is sent|must|is how))/g, (_m, k: string) => `"${keyWords(k)}"`)
    .replace(/\b([a-z]+(?:[A-Z][a-z0-9]*)*(?:Sen|Id|Ids|Date|DD|At)|[a-z]+[A-Z][A-Za-z]*(?:Status|Terms|Owner|Unit|Action|Code))\b/g, (w) => (/^[a-z]+$/.test(w) ? w : keyWords(w)));
}

// ── which company, which record ─────────────────────────────────────────────

/** The companies, as the screens name them. Records belong to the factory unless they name the sister company. */
export function companyName(record: Obj | null): string {
  const code = String(record?.purchaseOrgCode ?? record?.salesOrgCode ?? record?.orgCode ?? "").toUpperCase();
  return code === "OHANA" ? "OHANA MARKETING SDN BHD" : "HOOKKA INDUSTRIES SDN BHD";
}

const NUMBER_KEYS = ["companySOId", "doNo", "poNo", "caseNo", "grnNo", "invoiceNo", "pvNo", "penaltyNo", "piNo", "empNo", "code", "number"];
const NAME_KEYS = ["customerName", "supplierName", "name", "displayName", "workerName", "title"];
const first = (o: Obj, keys: string[]): string => {
  for (const k of keys) if (typeof o[k] === "string" && o[k]) return o[k] as string;
  return "";
};

/** "SO-2612-001 (Ikea)": the number and name staff use; '' when the record shows neither. */
export function recordName(record: Obj | null): string {
  if (!record) return "";
  const no = first(record, NUMBER_KEYS);
  const name = first(record, NAME_KEYS);
  return no && name && no !== name ? `${no} (${name})` : no || name;
}
