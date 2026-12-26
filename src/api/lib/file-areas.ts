// Every kind of file belongs to an area of the system, and a kind that is not
// listed is refused. Flow documents keep their own map in src/lib/flow-files.ts;
// this covers the rest. An area list is "read on any one of these": every
// permission that opens a screen showing that kind of file.
import { flowFileResource } from "../../lib/flow-files";
import { DRIVERS_READ, EQUIPMENT_READ } from "./read-gates";

const PRODUCT_AREAS = [
  "products", "customers", "customer-products", "sales-orders", "quotations",
  "consignments", "production-orders", "inventory",
];

const ACCOUNTING_TYPES: ReadonlySet<string> = new Set(["payment_voucher", "other_party_bill", "journal_entry"]);

const AREAS_BY_TYPE: Record<string, readonly string[]> = {
  SO: ["sales-orders"],
  SO_LINE: ["sales-orders", "delivery-orders"],
  "purchase-invoice-source": ["purchase-invoices"],
  PRODUCT: PRODUCT_AREAS,
  product: PRODUCT_AREAS,
  PRODUCTION_ORDER: ["production-orders"],
  SERVICE_ORDER: ["service-orders", "service-cases"],
  modular: PRODUCT_AREAS,
  equipment: EQUIPMENT_READ,
  SERVICE_CASE: ["service-cases", "service-orders"],
  RD_PROJECT: ["rd-projects"],
  THREE_PL_PROVIDER: DRIVERS_READ,
  "worker-penalty": ["worker-penalties"],
  "org-photo": ["users"],
  announcement: ["announcements"],
  payment_voucher: ["accounting"],
  other_party_bill: ["accounting"],
  journal_entry: ["accounting"],
};

/** The areas a file type belongs to; null for a type nobody mapped. */
export function fileAreas(resourceType: unknown): readonly string[] | null {
  const type = String(resourceType ?? "").trim();
  const flow = flowFileResource(type);
  if (flow) return [flow];
  if (type.startsWith("product:")) return PRODUCT_AREAS;
  return Object.prototype.hasOwnProperty.call(AREAS_BY_TYPE, type) ? AREAS_BY_TYPE[type] : null;
}

/** Accounting attachments are changed only by someone who may change the books. */
export function isAccountingFile(resourceType: unknown): boolean {
  return ACCOUNTING_TYPES.has(String(resourceType ?? "").trim());
}
