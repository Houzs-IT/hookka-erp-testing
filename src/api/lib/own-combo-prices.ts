// A company-wide sofa combo price is only a reference (owner 2026-12-31): adding,
// changing or removing one must never move what a customer pays. Orders read the
// company's rules for a customer without combo prices of its own, so before one
// changes, keepCustomerComboPrices copies those in force to each such customer and
// marks the customer (customers.own_combo_prices). A marked customer is priced by
// its own rules only, so a combo added company-wide later does not reach it either.
//
// The copies carry from_company = 1 and rank where the company rule ranked
// (comboRulePriority), so a price agreed with the customer still comes first. A
// company price dated in the future is not copied. Both columns are read through
// SELECT * because they exist only after the first such change.
import { todayYmdMY } from "../../lib/utils";
import type { ComboRuleInput } from "./sofa-combo";
import { onceSelfApply } from "./self-apply";

type Row = Record<string, unknown>;
const on = (v: unknown) => v === 1 || v === "1" || v === true;

export const isFromCompany = (r: object): boolean =>
  on((r as Row).fromCompany ?? (r as Row).from_company);

/** Customers priced by their own combo rules only: all of them, or just the one asked for. */
export async function ownComboCustomers(db: D1Database, customerId?: string): Promise<Set<string>> {
  const res = customerId
    ? await db.prepare("SELECT * FROM customers WHERE id = ?").bind(customerId).all<Row>()
    : await db.prepare("SELECT * FROM customers").all<Row>();
  return new Set(
    (res.results ?? [])
      .filter((r) => on(r.ownComboPrices ?? r.own_combo_prices))
      .map((r) => String(r.id)),
  );
}

/** The rules that may price an order of this customer dated `asOf`. */
export async function comboRulesFor(
  db: D1Database,
  customerId: string,
  asOf: string,
  /** Throw on a damaged rule instead of leaving it out. */
  mustRead = false,
): Promise<ComboRuleInput[]> {
  const [res, own] = await Promise.all([
    db
      .prepare("SELECT * FROM sofa_combo_rules WHERE (customerId = ? OR customerId IS NULL) AND effectiveFrom <= ?")
      .bind(customerId, asOf)
      .all<Row>(),
    ownComboCustomers(db, customerId),
  ]);
  const rules: ComboRuleInput[] = [];
  for (const r of res.results ?? []) {
    if (!r.customerId && own.has(customerId)) continue;
    try {
      rules.push({
        baseModel: String(r.baseModel ?? ""),
        componentSizes: JSON.parse(String(r.componentSizes || "[]")),
        fabricTier: r.fabricTier as ComboRuleInput["fabricTier"],
        pricesByHeight: JSON.parse(String(r.pricesByHeight || "{}")),
        customerId: (r.customerId as string | null) ?? null,
        effectiveFrom: String(r.effectiveFrom),
        fromCompany: isFromCompany(r),
      });
    } catch (e) {
      if (mustRead) throw e;
      /* skip a malformed rule row */
    }
  }
  return rules;
}

const ensureColumns = onceSelfApply("own-combo-prices", [
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS own_combo_prices INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE sofa_combo_rules ADD COLUMN IF NOT EXISTS from_company INTEGER NOT NULL DEFAULT 0",
]);

/**
 * Give every customer (or the one named) that still reads the company's combo
 * prices its own copy of them. Throws when it cannot: the caller must not go on to
 * change the company price then. Returns how many dated prices were copied.
 */
export async function keepCustomerComboPrices(db: D1Database, onlyCustomerId?: string): Promise<number> {
  await ensureColumns(db);
  const [customers, own] = await Promise.all([
    onlyCustomerId ? [onlyCustomerId] : db.prepare("SELECT id FROM customers").all<{ id: string }>().then((r) => (r.results ?? []).map((x) => x.id)),
    ownComboCustomers(db, onlyCustomerId),
  ]);
  const ids = customers.filter((id) => !own.has(id));
  let copied = 0;
  for (let i = 0; i < ids.length; i += 200) {
    const part = ids.slice(i, i + 200);
    const marks = part.map(() => "?").join(",");
    // Copy and mark together. The id is made from both ids, so two changes saved at
    // the same moment cannot copy twice. Left out: a price that a rule of the
    // customer's own for the same set outranks on every date.
    const [inserted] = await db.batch([
      db
        .prepare(
          `INSERT INTO sofa_combo_rules
             (id, baseModel, componentSizes, fabricTier, pricesByHeight,
              customerId, effectiveFrom, notes, createdBy, created_at, from_company)
           SELECT 'scr-' || cu.id || '-' || m.id, m.baseModel, m.componentSizes, m.fabricTier, m.pricesByHeight,
                  cu.id, m.effectiveFrom, m.notes, m.createdBy, m.created_at, 1
             FROM customers cu
             JOIN sofa_combo_rules m ON m.customerId IS NULL AND m.effectiveFrom <= ?
            WHERE cu.id IN (${marks}) AND cu.own_combo_prices = 0
              AND NOT EXISTS (
                SELECT 1 FROM sofa_combo_rules o
                 WHERE o.customerId = cu.id AND o.baseModel = m.baseModel
                   AND o.componentSizes = m.componentSizes AND o.fabricTier = m.fabricTier
                   AND o.effectiveFrom <= m.effectiveFrom)
           ON CONFLICT (id) DO NOTHING`,
        )
        .bind(todayYmdMY(), ...part),
      db.prepare(`UPDATE customers SET own_combo_prices = 1 WHERE id IN (${marks})`).bind(...part),
    ]);
    copied += inserted?.meta?.changes ?? 0;
  }
  return copied;
}
