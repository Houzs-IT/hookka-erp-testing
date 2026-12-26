// What a person reads when the server answers with a code or a permission key
// only. ONE list, used by the screens (humanize-error.ts) and by what the AI
// connector shows (api/lib/mcp-words.ts). Add the sentence here when a route
// starts to answer with a new bare code.

/** Codes (compared ignoring case) → a sentence saying what happened and what to do. */
export const CODE_WORDS: Record<string, string> = {
  unauthorized: "Please sign in again.",
  unauthenticated: "Please sign in again.",
  forbidden: "You do not have permission for this. Ask a Super Admin for access.",
  "not found": "This record was not found. It may have been removed — refresh and try again.",
  unknown_dept: "That department was not found. Choose another one.",
  punch_in_first: "Clock in first, then try again.",
  punched_out: "This person has punched out for today. The office can complete the card.",
  pin_setup_needs_phone: "Your phone number is not on file yet. Ask the office to add it, then set your PIN.",
  pin_reset_required: "Your PIN has to be set again before you can sign in.",
  pin_not_set: "You have no PIN yet. Set your PIN first.",
  invalid_redirect_uri: "The app that is connecting sent an address Hookka does not accept. Ask IT to check the connection.",
  invalid_client_metadata: "The app that is connecting sent details Hookka does not accept. Ask IT to check the connection.",
};

const ACTION_WORDS: Record<string, string> = {
  read: "see", create: "add to", update: "change", delete: "remove from", approve: "approve", post: "post", check: "check",
};

/** Permission keys whose menu name is not the key itself. */
export const AREA_WORDS: Record<string, string> = {
  "cn-packing-lists": "Consignment Packing Lists", "cnc-templates": "CNC Templates", "cnc-cut-list": "CNC Cut List",
  bom: "BOM", "bom-master-templates": "BOM Templates", "component-boms": "Component BOMs", grn: "Goods Receipt",
  "purchase-orders": "Purchase Order", "purchase-invoices": "Purchase Invoice", "purchase-returns": "Purchase Return",
  "delivery-orders": "Delivery Order", "delivery-returns": "Delivery Return", "consignment-orders": "Consignment Order",
  "consignment-notes": "Consignment Note", consignments: "Consignment", "production-orders": "Production",
  "qc-inspections": "QC / Quality", "qc-templates": "QC / Quality", "qc-pending": "QC / Quality", "rd-projects": "R&D Projects",
  "rd-team-members": "R&D Team", "sales-leads": "Sales Pipeline", "e-invoices": "e-Invoice", mrp: "MRP", fx: "Exchange Rates",
  kpi: "KPI", mdm: "Master Data", "kv-config": "Settings", accounting: "Accounting", "fg-units": "Finished Goods Units",
  "it-support": "IT Support", "wip-times": "WIP Times", "scan-po": "Scan Customer PO", "scan-supplier": "Scan Supplier Documents",
  "scan-finance": "Scan Finance Documents", "scan-queue": "Scan Queue", "mail-center": "Mail Center", "three-pl-drivers": "3PL Drivers",
  "three-pl-vehicles": "3PL Vehicles", "three-pl-state-rates": "3PL State Rates", "working-hour-entries": "Working Hours",
  "customer-crm": "Customer Follow-ups", "customer-maintenance": "Customer Setup", "maintenance-config": "Maintenance Setup",
  "maintenance-logs": "Maintenance Records", "agent-console": "Agent Console", "org-chart": "Org Chart", attendance: "Attendance",
};

/** "purchase-orders" → "Purchase Order", "stock-take" → "Stock Take". */
export function areaWords(key: string): string {
  return AREA_WORDS[key] ?? key.split(/[-_]/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

const PERMISSION = /^[a-z][a-z0-9-]*:[a-z][a-z-]*$/;

/** "sales-orders:update" (or "a:b or c:d", "a:b|c:d") → "change Sales Orders". Anything else is returned as it is. */
export function permissionWords(keys: string): string {
  return keys
    .split(/\s+or\s+|\|/)
    .map((one) => {
      const t = one.trim();
      if (!PERMISSION.test(t)) return t;
      const [area, action] = t.split(":");
      return `${ACTION_WORDS[action] ?? `${action.replace(/-/g, " ")} in`} ${areaWords(area)}`;
    })
    .join(" or ");
}

/**
 * The sentence for a server answer that is only a code or a permission key, or
 * null when the text is already something else (a sentence, or nothing). An
 * unknown code gives a general sentence with the code kept for IT.
 */
export function codeSentence(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  const known = CODE_WORDS[t.toLowerCase().replace(/[.!]$/, "")];
  if (known) return known;
  if (PERMISSION.test(t)) return `You do not have permission to ${permissionWords(t)}. Ask a Super Admin for access.`;
  // A bare code in capitals. Lower-case tokens are left to the caller: they are as often a column name.
  if (/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$|^[A-Z]{6,}$/.test(t)) return `That did not work. Please tell IT (code: ${t}).`;
  return null;
}

/** Why a colleague's change cannot be approved ("the leaves:update permission", "read access to leaves") → "permission to change Leaves". */
export function blockedWords(blocked: string): string {
  const key = /^the (.+) permission$/.exec(blocked);
  if (key) return `permission to ${permissionWords(key[1])}`;
  const read = /^read access to (.+)$/.exec(blocked);
  if (read) return `permission to see ${areaWords(read[1])}`;
  return "permission for this";
}
