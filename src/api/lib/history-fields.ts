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
import { hasAnyRead, hasPermission, requirePermission, requireSuperAdmin } from "./rbac";
import { fileAreas } from "./file-areas";
import { CONSIGNMENT_VALUES_READ, FABRIC_PRICE_READ, STOCK_ADJUSTMENT_VALUES_READ, TRIP_RATES_READ } from "./read-gates";
import { getOrgId } from "./tenant";
import { maySeeWorkerPrivate, WORKER_PRIVATE_FIELDS } from "./worker-private";
import { GATED_KEYS, isVariantsConfigKey, PRICE_KEYS } from "../routes/kv-config";
import { getMailScope } from "../routes/mail-center";

type Row = { resource: string; resourceId?: string; action?: string; actorUserId?: string | null; before: unknown; after: unknown };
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

/** Amounts whose stored name lost its capitals and underscores, so the ending alone does not tell ("chosen" is none). */
const AMOUNTS = new Set([
  "sen", "amountsen", "basicsalarysen", "laborsen", "laboursen", "linetotalsen", "materialsen", "rateperextradropsen",
  "ratepertripsen", "ratesen", "tiermaterialsen", "totallaborsen", "totalsen", "unitsen", "valuesen",
]);
const isAmount = (k: string) => /Sen$|_sen$|_SEN$/.test(k) || AMOUNTS.has(plain(k));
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
const partsOf = (row: Row) => [row.after, row.before].map((v) => (v && typeof v === "object" ? (v as Record<string, unknown>) : {}));
const valueOf = (row: Row, ...fields: string[]) =>
  partsOf(row).flatMap((part) => fields.map((f) => part[f])).find((v) => v !== undefined);

/** The label list is open to every Mail Center reader; the rest names the change itself. */
const isLabelField = named("name", "color", "via", "confirmationId", "tool", "calls");
const isAddressField = named("address", "label", "active", "assignedUserId", "assignedUserName", "assignedDept", "assignedPosition");
const isAccessField = named("addressId", "userId", "level");
/** Whether an entry changed a mailbox setting; none of these fields is one of a mail's own. */
const mailSetting = (row: Row): "address" | "access" | null => {
  const fields = partsOf(row).flatMap(Object.keys).filter((k) => !isLabelField(k));
  if (!fields.length) return null;
  return fields.every(isAddressField) ? "address" : fields.every(isAccessField) ? "access" : null;
};

/**
 * Mail: the reader's own mailboxes, as in GET /api/mail-center/threads/:id, and what they sent themselves.
 * A mailbox setting: the Super Admin, who sets them; an address also to whoever GET /addresses shows it to.
 */
const mayOpenMail: Reader = async (c, rows) => {
  const orgId = getOrgId(c);
  const scope = await getMailScope(c, orgId);
  const setsThem = isRole(c, "SUPER_ADMIN");
  if (scope.isAdmin && setsThem) return true;
  const inScope = (address: unknown) => scope.isAdmin || scope.addresses.includes(String(address ?? "").toLowerCase());
  const open = new Set<string>();
  const ids = [...new Set(rows.map((r) => r.resourceId ?? ""))];
  if (ids.length && !scope.isAdmin) {
    const list = ids.map(() => "?").join(", ");
    const res = await c.var.DB.prepare(
      `SELECT id, mailbox_address AS address FROM email_threads WHERE org_id = ? AND id IN (${list})
       UNION ALL SELECT id, address FROM email_addresses WHERE org_id = ? AND id IN (${list})`,
    )
      .bind(orgId, ...ids, orgId, ...ids)
      .all<{ id: string; address: string | null }>();
    for (const box of res.results ?? []) if (inScope(box.address)) open.add(box.id);
  }
  const mine = own(c);
  return (row) => {
    const setting = mailSetting(row);
    if (setting && setsThem) return true;
    if (setting === "access") return false;
    if (setting === "address") return scope.isAdmin || open.has(row.resourceId ?? "") || inScope(valueOf(row, "address"));
    return scope.isAdmin || open.has(row.resourceId ?? "") || mine(row);
  };
};

/** Files: read on the area the file belongs to, as in GET /api/files. */
const mayOpenFile: Reader = async (c, rows) => {
  if (isRole(c, "SUPER_ADMIN", "ADMIN")) return true;
  const typeOf = (row: Row) => valueOf(row, "resourceType", "resource_type");
  const seen = new Map<unknown, boolean>([[undefined, true]]);
  for (const type of new Set(rows.map(typeOf))) {
    const areas = fileAreas(type);
    if (type !== undefined) seen.set(type, !!areas && (await hasAnyRead(c, areas)));
  }
  return (row) => !valueOf(row, "__unparseable") && seen.get(typeOf(row)) === true;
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
  // The option lists are open; what an option adds to the price is not.
  "kv-config": [{
    hides: (k, v) => PRICE_KEYS.has(k) && typeof v === "number",
    shownTo: async (c) => (await hasPermission(c, "product-pricing", "read")) || ((row) => !isVariantsConfigKey(row.resourceId ?? "")),
  }],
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

/** Whether these record types leave out nothing for this reader, whatever the entry. */
export async function seesWholeHistory(c: Context<Env>, resources: string[]): Promise<boolean> {
  for (const rule of new Set(resources.flatMap(rulesOf))) if ((await rule.shownTo(c, [])) !== true) return false;
  return true;
}

/** The field of a stored key: a changed line is kept as "Price from 2026-01-01.basePriceSen". */
const fieldOf = (key: string) => key.slice(key.lastIndexOf(".") + 1);

function clean(value: unknown, hides: (field: string, value: unknown) => boolean): unknown {
  if (Array.isArray(value)) return value.map((v) => clean(v, hides));
  if (typeof value === "string" && /^\s*[[{]/.test(value)) return cleanText(value, hides);
  if (!value || typeof value !== "object") return value;
  // A value that could not be read back is raw text, with no fields to tell apart.
  if ((value as { __unparseable?: unknown }).__unparseable) return { __unparseable: true };
  return Object.fromEntries(Object.entries(value).filter(([k, v]) => !hides(fieldOf(k), v)).map(([k, v]) => [k, clean(v, hides)]));
}

/** A list or record kept as text follows the same rule inside. Text that names fields but cannot be
 *  read as a record is not shown; other text stays as it is. */
function cleanText(text: string, hides: (field: string, value: unknown) => boolean): string {
  let stored: unknown;
  try {
    stored = JSON.parse(text);
  } catch {
    return /"[^"]+"\s*:/.test(text) ? "[unreadable]" : text;
  }
  const left = JSON.stringify(clean(stored, hides));
  return left === JSON.stringify(stored) ? text : left;
}

function without(value: unknown, rule: Rule): unknown {
  if (rule.hides === "everything") return null;
  const out = clean(value, rule.hides);
  if (!rule.mark || !out || typeof out !== "object" || Array.isArray(out)) return out;
  // The mark says something was left out, so an entry that lost nothing does not carry it.
  return JSON.stringify(out) === JSON.stringify(value) ? out : { ...out, ...rule.mark };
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

// ---------------------------------------------------------------------------
// One record's history of accounts, settings and agents opens with the right of
// its own page, on top of the read right of its name. (In the feed these are the
// Super Admin's: SECURITY_RESOURCES in audit-modules.ts.) "users" has no rule:
// its page asks for users:read, and so does its history.
// ---------------------------------------------------------------------------
type Entries = (c: Context<Env>, resourceId: string) => Promise<Response | ((row: Row) => boolean)>;

/** What Settings > AI Connector shows everyone: the switches and the kinds of alert. */
const CONNECTOR_SWITCH = /^(actions$|(action|module|module-high|switch|alert-type):)/;

/** What the Agent Console and the assistant's agent_overview and teach_agent tools show: how the agents are set, their runs, their rules. */
const AGENT_ENTRIES = new Set([
  "pause", "resume", "auto_on", "auto_off", "gate", "phase", "kill-all", "kill-all-off", "run-now", "teach", "teach-retire",
]);

/** Sign-ins and questions to the assistant: the Super Admin's, and a person's own. */
const ownOnly: Entries = async (c) => {
  const me = who(c, "userId");
  return (row) => isRole(c, "SUPER_ADMIN") || (!!me && [row.actorUserId, row.resourceId].includes(me));
};

const ENTRIES: Record<string, Entries> = {
  auth: ownOnly,
  "auth-oauth": ownOnly,
  "auth-totp": ownOnly,
  "connect-login": ownOnly,
  "assistant-sql": ownOnly,
  "assistant-tool": ownOnly,
  "assistant-attachment": ownOnly,
  "user-permissions": async (c) => requireSuperAdmin(c) ?? (() => true),
  // GET /api/kv-config/:key: finance settings ask for their page's right.
  "kv-config": async (c, key) => {
    const gate = GATED_KEYS.find((g) => g.test(key));
    return (gate && (await requirePermission(c, gate.resource, "read"))) ?? (() => true);
  },
  // GET /api/mcp-admin/me and its siblings: the switches, and what is about the person.
  "ai-connector": async (c) => {
    const me = who(c, "userId");
    return (row) => {
      if (isRole(c, "SUPER_ADMIN")) return true;
      const id = row.resourceId ?? "";
      if (CONNECTOR_SWITCH.test(id)) return true;
      if (!me || valueOf(row, "leakCheck") !== undefined) return false;
      const people = ["request", "ownerId", "delegateId", "decidedFor"].map((f) => valueOf(row, f));
      return [row.actorUserId, id, ...people].includes(me) || id.endsWith(`:${me}`);
    };
  },
  // Every signed-in person can ask the assistant for how the agents are set, their
  // runs and their rules. Parameters and roll-backs are on the Super Admin's pages.
  agents: async (c) => {
    const planning = await hasPermission(c, "production-orders", "read");
    return (row) => {
      const action = row.action ?? "";
      if (isRole(c, "SUPER_ADMIN") || AGENT_ENTRIES.has(action)) return true;
      return planning && /^proposals-(approve|reject)$/.test(action);
    };
  },
};

/** Whether a record's history has a rule for which entries open (the same test goes through it). */
export const hasEntryRule = (resource: string): boolean => Object.hasOwn(ENTRIES, resource);

/** Which entries of one record this reader may open, or the page's own refusal. */
export async function entriesForReader(c: Context<Env>, resource: string, resourceId: string): Promise<Response | ((row: Row) => boolean)> {
  return hasEntryRule(resource) ? ENTRIES[resource](c, resourceId) : () => true;
}
