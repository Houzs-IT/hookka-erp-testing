/**
 * Masked money in quick answers (PR G).
 *
 * readValue drops a money field the person may not see (makeRedactor), and a
 * quick answer's summariser then reads the missing field as 0. So a person
 * without price access would read "salesOrdersRm: 0" — a wrong figure, not a
 * hidden one. And a summariser that sums a field the redactor did not
 * recognise (a "SOFA" bucket in sen) would print the real amount.
 *
 * maskHiddenMoney walks a quick answer's summary. When the answer says a money
 * family was hidden (price, cost, salary), every field of that family in the
 * summary prints HIDDEN_MONEY instead of its number, whatever the number is,
 * so it is never 0, never a partial total and never a leak. A quantity
 * (qty / units / count / sets ...) is never money.
 */
import { REDACTION_RULES } from "./mcp-access";

export const HIDDEN_MONEY = "hidden (no access)";
export const HIDDEN_MONEY_NOTE = `Amounts you have no access to show as "${HIDDEN_MONEY}" and are left out of every total.`;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** Output keys that are a count or a quantity, never money. */
const NOT_MONEY = /(qty|quantity|quantities|units|pcs|count|sets|lines|orders|days|minutes|workers|number|id|code|date|at|name|note|status|period|from|to)$/i;

/** Keys inside a money-named object that are counts ({products: 12}). */
const COUNT_KEY = /^(products|items|skus|lines|rows|count|n|qty|quantity|customers|suppliers|orders)$/i;

/** The summary's own money keys, per hidden family (summaries say Rm / Sen; costs and margins by name). */
const OUTPUT_MONEY: Record<string, (k: string) => boolean> = {
  price: (k) => /(rm|sen)$|price|revenue|amount|subtotal|grandtotal/i.test(k),
  cost: (k) => /cost|cogs|margin|markup|profit/i.test(k),
  salary: (k) => REDACTION_RULES.find((r) => r.family === "salary")?.test(k) ?? false,
};

/** "RM 1,234.50" inside a sentence (not a code such as "ZZTEST-RM-3"). */
const RM_TEXT = /(?<![\w-])RM ?-?\d[\d,]*(?:\.\d+)?/g;

/** The summary with every field of a hidden money family masked; masked = whether anything was. */
export function maskHiddenMoney(summary: Obj, hidden: readonly string[]): { value: Obj; masked: boolean } {
  const tests = hidden.map((f) => OUTPUT_MONEY[f]).filter((t): t is (k: string) => boolean => !!t);
  if (!tests.length) return { value: summary, masked: false };
  const priceHidden = hidden.includes("price");
  let masked = false;
  const isMoney = (k: string) => !NOT_MONEY.test(k) && tests.some((t) => t(k));
  const walk = (v: unknown, depth: number): unknown => {
    if (depth > 40) return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    if (typeof v === "string" && priceHidden && RM_TEXT.test(v)) {
      RM_TEXT.lastIndex = 0;
      masked = true;
      return v.replace(RM_TEXT, `RM ${HIDDEN_MONEY}`);
    }
    if (!isObj(v)) return v;
    const out: Obj = {};
    let moneyHere = false;
    for (const [k, val] of Object.entries(v)) {
      // A money-named object that only holds counts (customer_overview's priceList: {products: N}) is not money.
      const onlyCounts = isObj(val) && Object.keys(val).length > 0 && Object.entries(val).every(([kk, vv]) => COUNT_KEY.test(kk) && (typeof vv === "number" || vv === null));
      if (isMoney(k) && !onlyCounts && val !== null && val !== undefined && (typeof val === "number" || isObj(val) || Array.isArray(val) || /^-?[\d,.]+$/.test(String(val)))) {
        out[k] = HIDDEN_MONEY;
        masked = moneyHere = true;
      } else out[k] = walk(val, depth + 1);
    }
    // A change % next to a hidden amount is worked out from it: hide it too.
    if (moneyHere) for (const k of Object.keys(out)) if (/(change|growth)pct$/i.test(k) && out[k] !== null) out[k] = HIDDEN_MONEY;
    return out;
  };
  const value = walk(summary, 0) as Obj;
  RM_TEXT.lastIndex = 0;
  return { value: masked ? { ...value, moneyNote: HIDDEN_MONEY_NOTE } : value, masked };
}
