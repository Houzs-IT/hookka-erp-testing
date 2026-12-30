// A change history follows the same field rules as the record: a field the
// record's own page leaves out for a reader is left out of its history too, for
// old entries as well (it happens on reading). The entry itself stays, with its
// date, person and action. Every route that sends before / after values passes
// its rows through historyForReader; a record type whose page starts hiding a
// field gets a rule here.
import type { Context } from "hono";
import type { Env } from "../worker";
import { auditModuleOf } from "./audit-modules";
import { hasAnyRead } from "./rbac";
import { CONSIGNMENT_VALUES_READ } from "./read-gates";
import { maySeeWorkerPrivate, WORKER_PRIVATE_FIELDS } from "./worker-private";

type Reader = (c: Context<Env>) => Promise<boolean>;
type Rule = {
  /** Who is shown these fields: the right the record's page asks for. */
  shownTo: Reader;
  /** The hidden fields by name, or the whole content where the page itself is refused. */
  hides: "everything" | ((field: string) => boolean);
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
};

const rulesOf = (resource: string): Rule[] => {
  for (const name of [resource, auditModuleOf(resource).perm]) if (Object.hasOwn(RULES, name)) return RULES[name];
  return [];
};

/** The field of a stored key: a changed line is kept as "Price from 2026-01-01.basePriceSen". */
const fieldOf = (key: string) => key.slice(key.lastIndexOf(".") + 1);

function clean(value: unknown, hides: (field: string) => boolean): unknown {
  if (Array.isArray(value)) return value.map((v) => clean(v, hides));
  if (!value || typeof value !== "object") return value;
  // A value that could not be read back is raw text, with no fields to tell apart.
  if ((value as { __unparseable?: unknown }).__unparseable) return { __unparseable: true };
  return Object.fromEntries(Object.entries(value).filter(([k]) => !hides(fieldOf(k))).map(([k, v]) => [k, clean(v, hides)]));
}

function without(value: unknown, rule: Rule): unknown {
  if (rule.hides === "everything") return null;
  const out = clean(value, rule.hides);
  return rule.mark && out && typeof out === "object" && !Array.isArray(out) ? { ...out, ...rule.mark } : out;
}

/** The same entries, each without the fields this reader is not shown on the record itself. */
export async function historyForReader<T extends { resource: string; before: unknown; after: unknown }>(
  c: Context<Env>,
  rows: T[],
): Promise<T[]> {
  const hidden = new Map<Rule, boolean>();
  for (const rule of new Set(rows.flatMap((r) => rulesOf(r.resource)))) hidden.set(rule, !(await rule.shownTo(c)));
  return rows.map((row) => {
    const rules = rulesOf(row.resource).filter((r) => hidden.get(r));
    if (!rules.length) return row;
    return {
      ...row,
      before: rules.reduce(without, row.before),
      after: rules.reduce(without, row.after),
    };
  });
}
