// A change history follows the same field rules as the record: a field the
// record's own page leaves out for a reader is left out of its history too, for
// old entries as well (it happens on reading). The entry itself stays, with its
// date, person and action. Every route that sends before / after values passes
// its rows through historyForReader; a record type whose page starts hiding a
// field gets a rule here. The name to list is the audit resource; the AI
// connector writes under the module names of mcp-write-catalog.json.
import type { Context } from "hono";
import type { Env } from "../worker";
import { auditModuleOf } from "./audit-modules";
import { hasAnyRead } from "./rbac";
import { fileAreas } from "./file-areas";
import { CONSIGNMENT_VALUES_READ, FABRIC_PRICE_READ, STOCK_ADJUSTMENT_VALUES_READ, TRIP_RATES_READ } from "./read-gates";
import { getOrgId } from "./tenant";
import { maySeeWorkerPrivate, WORKER_PRIVATE_FIELDS } from "./worker-private";
import { PRICE_KEYS } from "../routes/kv-config";
import { getMailScope } from "../routes/mail-center";

type Row = { resource: string; resourceId?: string; actorUserId?: string | null; before: unknown; after: unknown };
/** Yes or no for every entry, or entry by entry where the page decides per record. */
type Reader = (c: Context<Env>, rows: Row[]) => Promise<boolean | ((row: Row) => boolean)>;
type Rule = {
  /** Who is shown these fields: the right the record's page asks for. */
  shownTo: Reader;
  /** The hidden fields by name, or the whole content where the page itself is refused. */
  hides: "everything" | ((field: string, value: unknown) => boolean);
  /** Added to a cleaned part, so the page can say that something is hidden. */
  mark?: Record<string, true>;
};

const anyRead = (...resources: string[]): Reader => (c) => hasAnyRead(c, resources);
/** One spelling: entries hold basePriceSen, base_price_sen and basepricesen. */
const plain = (s: string) => s.toLowerCase().replace(/_/g, "");

const isAmount = (k: string) => /sen$/.test(plain(k));
const isCost = (k: string) => /cost/i.test(k) || (isAmount(k) && !/price/i.test(k));
const isPrice = (k: string) => /price/i.test(k) && !isCost(k);
const PRIVATE = new Set([...WORKER_PRIVATE_FIELDS].map(plain));

const PRICE: Rule = { hides: isPrice, shownTo: anyRead("product-pricing") };
const PRODUCT: Rule[] = [PRICE, { hides: isCost, shownTo: anyRead("product-costing", "cost-ledger") }];

const named = (...fields: string[]) => {
  const set = new Set(fields.map(plain));
  return (k: string) => set.has(plain(k));
};
const who = (c: Context<Env>, key: "userId" | "userRole") =>
  String((c as unknown as { get: (k: string) => unknown }).get(key) ?? "");
const isRole = (c: Context<Env>, ...roles: string[]) => roles.includes(who(c, "userRole").toUpperCase());
const own = (c: Context<Env>) => {
  const me = who(c, "userId");
  return (row: Row) => !!me && row.actorUserId === me;
};
const valueOf = (row: Row, field: string) =>
  [row.after, row.before].map((v) => (v as Record<string, unknown> | null)?.[field]).find((v) => v !== undefined);

/** Mail: the reader's own mailboxes, as in GET /api/mail-center/threads/:id, and what they sent themselves. */
const mayOpenMail: Reader = async (c, rows) => {
  const orgId = getOrgId(c);
  const scope = await getMailScope(c, orgId);
  if (scope.isAdmin) return true;
  const ids = [...new Set(rows.map((r) => r.resourceId))];
  const res = await c.var.DB.prepare(`SELECT id, mailbox_address FROM email_threads WHERE org_id = ? AND id IN (${ids.map(() => "?").join(", ")})`)
    .bind(orgId, ...ids)
    .all<{ id: string; mailbox_address?: string | null; mailboxAddress?: string | null }>();
  const open = new Set(
    (res.results ?? []).filter((t) => scope.addresses.includes(String(t.mailboxAddress ?? t.mailbox_address ?? "").toLowerCase())).map((t) => t.id),
  );
  const mine = own(c);
  return (row) => open.has(row.resourceId ?? "") || mine(row);
};
/** The label list is open to every Mail Center reader; the rest names the change itself. */
const isLabelField = named("name", "color", "via", "confirmationId", "tool", "calls");

/** Files: read on the area the file belongs to, as in GET /api/files. */
const mayOpenFile: Reader = async (c, rows) => {
  const seen = new Map<unknown, boolean>();
  for (const type of new Set(rows.map((r) => valueOf(r, "resourceType")))) {
    const areas = fileAreas(type);
    seen.set(type, type === undefined || (areas ? await hasAnyRead(c, areas) : isRole(c, "SUPER_ADMIN", "ADMIN")));
  }
  return (row) => !valueOf(row, "__unparseable") && seen.get(valueOf(row, "resourceType")) === true;
};

/** By audit resource, else by the module it belongs to. */
const RULES: Record<string, Rule[]> = {
  products: PRODUCT,
  "product-prices": PRODUCT,
  "customer-products": [PRICE],
  // The order's page shows no price; the price is the sales order line's.
  "production-orders": [
    { hides: (k) => isPrice(k) || isAmount(k), shownTo: anyRead("product-pricing", "revenue-figures", ...CONSIGNMENT_VALUES_READ) },
  ],
  workers: [{ hides: (k) => PRIVATE.has(plain(k)), shownTo: maySeeWorkerPrivate, mark: { payHidden: true } }],
  // Item group -> value: there is no field name to go by, and the page is a finance one.
  "stock-take": [{ hides: "everything", shownTo: anyRead("accounting") }],
  bom: [{ hides: named("labourCost", "materialCost", "totalCost"), shownTo: anyRead("product-costing", "cost-ledger") }],
  // The template page leaves nothing out.
  "bom-templates": [],
  "fabric-tracking": [{ hides: named("price"), shownTo: anyRead(...FABRIC_PRICE_READ) }],
  "maintenance-config": [{ hides: (k, v) => PRICE_KEYS.has(k) && typeof v === "number", shownTo: anyRead("product-pricing") }],
  "three-pl-vehicles": [{ hides: isAmount, shownTo: anyRead(...TRIP_RATES_READ) }],
  "three-pl-state-rates": [{ hides: isAmount, shownTo: anyRead(...TRIP_RATES_READ) }],
  // A write-off made from a service order: the same readers as the adjustment's own value.
  "service-orders": [{ hides: named("unitCostSen"), shownTo: anyRead(...STOCK_ADJUSTMENT_VALUES_READ) }],
  dashboard: [{ hides: named("valuationRm"), shownTo: anyRead("accounting") }],
  "cn-packing-lists": [{ hides: "everything", shownTo: anyRead("consignment-notes") }],
  files: [{ hides: "everything", shownTo: mayOpenFile }],
  "mail-center": [{ hides: (k) => !isLabelField(k), shownTo: mayOpenMail }],
  // Each person their own card; the rest is the Super Admin's.
  kpi: [{
    hides: "everything",
    shownTo: async (c) => isRole(c, "SUPER_ADMIN") || ((row) => !!who(c, "userId") && [row.resourceId, valueOf(row, "userId")].includes(who(c, "userId"))),
  }],
  "it-support": [{ hides: "everything", shownTo: async (c) => isRole(c, "SUPER_ADMIN") || own(c) }],
  // Reports go to the administrators.
  "content-reports": [{ hides: "everything", shownTo: async (c) => isRole(c, "SUPER_ADMIN", "ADMIN") || own(c) }],
};

const rulesOf = (resource: string): Rule[] => {
  for (const name of [resource, auditModuleOf(resource).perm]) if (Object.hasOwn(RULES, name)) return RULES[name];
  return [];
};

/** Whether a record type has field rules here (tests/history-follows-field-rules.test.mjs goes through every module the AI connector writes). */
export const hasFieldRules = (resource: string): boolean => rulesOf(resource).length > 0;

/** The field of a stored key: a changed line is kept as "Price from 2026-01-01.basePriceSen". */
const fieldOf = (key: string) => key.slice(key.lastIndexOf(".") + 1);

function clean(value: unknown, hides: (field: string, value: unknown) => boolean): unknown {
  if (Array.isArray(value)) return value.map((v) => clean(v, hides));
  if (!value || typeof value !== "object") return value;
  // A value that could not be read back is raw text, with no fields to tell apart.
  if ((value as { __unparseable?: unknown }).__unparseable) return { __unparseable: true };
  return Object.fromEntries(Object.entries(value).filter(([k, v]) => !hides(fieldOf(k), v)).map(([k, v]) => [k, clean(v, hides)]));
}

function without(value: unknown, rule: Rule): unknown {
  if (rule.hides === "everything") return null;
  const out = clean(value, rule.hides);
  return rule.mark && out && typeof out === "object" && !Array.isArray(out) ? { ...out, ...rule.mark } : out;
}

/** The same entries, each without the fields this reader is not shown on the record itself. */
export async function historyForReader<T extends Row>(c: Context<Env>, rows: T[]): Promise<T[]> {
  const byRule = new Map<Rule, T[]>();
  for (const row of rows) {
    for (const rule of rulesOf(row.resource)) {
      const its = byRule.get(rule);
      if (its) its.push(row);
      else byRule.set(rule, [row]);
    }
  }
  const shown = new Map<Rule, boolean | ((row: Row) => boolean)>();
  for (const [rule, its] of byRule) shown.set(rule, await rule.shownTo(c, its));
  return rows.map((row) => {
    const rules = rulesOf(row.resource).filter((rule) => {
      const s = shown.get(rule);
      return !(typeof s === "function" ? s(row) : s);
    });
    if (!rules.length) return row;
    return {
      ...row,
      before: rules.reduce(without, row.before),
      after: rules.reduce(without, row.after),
    };
  });
}
