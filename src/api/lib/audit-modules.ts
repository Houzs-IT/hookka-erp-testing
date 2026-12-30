// ---------------------------------------------------------------------------
// audit-modules.ts — which ERP module an audit_events.resource belongs to, so a
// whole-system change log (GET /api/audit-events/feed, the AI connector's
// system_changes) shows a person only the changes of modules they may read.
//
// Most audit resources are already permission resources ("sales-orders").
// The rest are aliases (old snake_case names, sub-records) or finance /
// stock sub-areas, mapped below. Sign-in, account, permission, connector and
// settings events are SECURITY: Super Admin only, whatever other rights a
// role has (a READ_ONLY role's "*:read" does not open them).
// ---------------------------------------------------------------------------

/** Audit resource -> the permission resource whose read opens it. */
const ALIAS: Record<string, string> = {
  sales_orders: "sales-orders",
  delivery_orders: "delivery-orders",
  service_cases: "service-cases",
  service_orders: "service-orders",
  employees: "workers",
  "employee-advances": "payslips",
  consignment: "consignments",
  "consignment-orders": "consignments",
  "cn-packing-lists": "delivery-orders",
  "packing-lists": "delivery-orders",
  "delivery-proposals": "delivery-orders",
  procurement: "purchase-orders",
  production: "production-orders",
  planning: "production-orders",
  "work-orders": "production-orders",
  "cnc-cut-list": "production-orders",
  "bom-templates": "bom",
  "stock-adjustments": "inventory",
  "stock-count": "inventory",
  "wip-inventory": "inventory",
  "stock-take": "inventory",
  "material-opening-stock": "inventory",
  journals: "accounting",
  "chart-of-accounts": "accounting",
  "opening-balance": "accounting",
  "fund-transfers": "accounting",
  "fx-settings": "accounting",
  "finance-settings": "accounting",
  "bank-reco": "accounting",
  "cash-position": "accounting",
  "official-receipts": "accounting",
  "payment-vouchers": "accounting",
  "supplier-payments": "accounting",
  "other-parties": "accounting",
  "other-party-bills": "accounting",
  "other-party-payments": "accounting",
  "trade-finance": "accounting",
  "fixed-assets": "accounting",
  "costing-settings": "cost-ledger",
  "product-prices": "product-pricing",
};

/** Security and administration events: Super Admin only. */
export const SECURITY_RESOURCES = new Set([
  "auth", "auth-oauth", "auth-totp", "bad_password", "account_disabled", "connect-login", "unknown_email",
  "users", "user-permissions", "ai-connector", "kv-config", "agents", "assistant-sql", "assistant-tool", "assistant-attachment",
]);

export type AuditModule = { resource: string; perm: string; superOnly: boolean };

/** The module an audit resource belongs to. */
export function auditModuleOf(resource: string): AuditModule {
  const r = String(resource ?? "").trim();
  if (SECURITY_RESOURCES.has(r)) return { resource: r, perm: "users", superOnly: true };
  return { resource: r, perm: Object.prototype.hasOwnProperty.call(ALIAS, r) ? ALIAS[r] : r, superOnly: false };
}

/** Whether a person may read an audit resource's changes: Super Admin always; security events nobody else; the rest by the module's read right. */
export async function mayReadAudit(resource: string, role: string, canRead: (perm: string) => Promise<boolean> | boolean): Promise<boolean> {
  if (role.toUpperCase() === "SUPER_ADMIN") return true;
  const m = auditModuleOf(resource);
  if (m.superOnly) return false;
  return !!(await canRead(m.perm));
}

/**
 * Keys never shown in a change, to anyone, through any reader: sign-in
 * secrets and identity numbers (IC, passport, bank account). Matched on the
 * key name, before any diff is made.
 */
export const NEVER_SHOWN_KEY =
  /(password|passwd|pwd|hash|salt|secret|token|totp|^otp|_otp|Otp|mfa|2fa|pin(code)?$|recovery|apikey|api_key|private|\bic\b|icno|ic_no|icnumber|ic_number|nric|mykad|passport|bankacc|bank_acc|bankaccount|bank_account|accountno|account_no|accountnumber|account_number|iban|swift|^bank$|bankdetails|bank_details|bankinfo|bank_info|bankname|bank_name|bankcode|bank_code|bankbranch|bank_branch)/i;

/** A copy with every NEVER_SHOWN_KEY removed at every level; removed = whether any was. */
export function stripNeverShown(v: unknown): { value: unknown; removed: boolean } {
  let removed = false;
  const walk = (x: unknown, depth: number): unknown => {
    if (depth > 40) return null;
    if (Array.isArray(x)) return x.map((y) => walk(y, depth + 1));
    if (x && typeof x === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(x as Record<string, unknown>)) {
        if (NEVER_SHOWN_KEY.test(k)) {
          removed = true;
          continue;
        }
        out[k] = walk(val, depth + 1);
      }
      return out;
    }
    return x;
  };
  return { value: walk(v, 0), removed };
}
