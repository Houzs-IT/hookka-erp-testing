// A company-wide option price (divan, leg and total heights, specials) is only a
// reference (owner 2026-12-31): changing or removing one must never move what a
// customer pays. An order takes the customer's own list and fills its gaps from the
// company list (mergeVariantsConfig), so before the company list changes,
// keepCustomerOptionPrices stores every option a customer lacks as the customer's
// own, at the price of that moment. An option added company-wide later is offered at
// the company price of the day it was added, and is kept the same way at the next change.
//
// Two places hold these prices and both are kept: kv_config, which orders read, and
// maintenance_config_history, which the quotation reads.
import { addMissingOptions } from "../../lib/variants-config-merge";
import { todayYmdMY } from "../../lib/utils";

const KEY = "variants-config";
type Config = Record<string, unknown>;

function parse(text: string | null | undefined, what: string): Config | null {
  if (!text) return null;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    v = undefined;
  }
  if (v === null) return null;
  if (typeof v !== "object" || Array.isArray(v)) {
    throw new Error(`${what} cannot be read, so nothing was changed.`);
  }
  return v as Config;
}

/**
 * Give every customer (or the one named) its own copy of the company options it
 * lacks. Throws when it cannot: the caller must not go on to change the company
 * list then. Returns how many customers got something.
 */
export async function keepCustomerOptionPrices(db: D1Database, onlyCustomerId?: string): Promise<number> {
  const today = todayYmdMY();
  const [kvRes, custRes, histRes] = await Promise.all([
    db.prepare("SELECT key, value FROM kv_config WHERE key = ? OR key LIKE ?").bind(KEY, `${KEY}:%`).all<{ key: string; value: string }>(),
    onlyCustomerId ? { results: [{ id: onlyCustomerId }] } : db.prepare("SELECT id FROM customers").all<{ id: string }>(),
    // The list in use today for each scope, and whether the customer has any of its own.
    db
      .prepare(
        `SELECT DISTINCT ON (scope) scope, config FROM maintenance_config_history
          WHERE effective_from <= ? ORDER BY scope, effective_from DESC, created_at DESC`,
      )
      .bind(today)
      .all<{ scope: string; config: string }>(),
  ]);
  const kv = new Map((kvRes.results ?? []).map((r) => [r.key, r.value]));
  const hist = new Map((histRes.results ?? []).map((r) => [r.scope, r.config]));
  const company = parse(kv.get(KEY), "The company's option list");
  if (!company) return 0;
  const companyDated = parse(hist.get("master"), "The company's dated option list");

  // Written out: the column's own default stops at the second, and the newest list is the one that counts.
  const now = new Date().toISOString();
  const guarded: D1PreparedStatement[] = [];
  const history: D1PreparedStatement[] = [];
  const got = new Set<string>();
  for (const { id } of custRes.results ?? []) {
    const key = `${KEY}:${id}`;
    const scope = `customer:${id}`;
    const stored = kv.get(key);
    const own = parse(stored, "A customer's own option list");
    const full = addMissingOptions(own, company);
    const text = JSON.stringify(full);
    if (text !== JSON.stringify(own ?? {})) {
      got.add(id);
      guarded.push(
        stored === undefined
          ? db.prepare("INSERT INTO kv_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING").bind(key, text, now)
          : // Only over the list that was read: a price saved for the customer meanwhile is not lost.
            db.prepare("UPDATE kv_config SET value = ?, updated_at = ? WHERE key = ? AND value = ?").bind(text, now, key, stored),
      );
    }

    // The quotation of a customer without a dated list of its own shows the company's: copy those dates.
    const ownDated = hist.get(scope);
    if (ownDated === undefined) {
      history.push(
        db
          .prepare(
            `INSERT INTO maintenance_config_history (id, scope, config, effective_from, notes, created_at, created_by)
             SELECT 'mch-own-' || ? || '-' || m.id, ?, m.config, m.effective_from, 'Kept from the company list', m.created_at, m.created_by
               FROM maintenance_config_history m WHERE m.scope = 'master' AND m.effective_from <= ?
             ON CONFLICT (id) DO NOTHING`,
          )
          .bind(id, scope, today),
      );
    }
    // What the quotation says now, then what only the orders' list has.
    const dated = parse(ownDated ?? hist.get("master"), "A dated option list");
    const datedFull = addMissingOptions(addMissingOptions(dated, companyDated), full);
    if (JSON.stringify(datedFull) !== JSON.stringify(dated ?? {})) {
      got.add(id);
      history.push(
        db
          .prepare("INSERT INTO maintenance_config_history (id, scope, config, effective_from, notes, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, NULL)")
          .bind(`mch-${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`, scope, JSON.stringify(datedFull), today, "Kept from the company list", now),
      );
    }
  }
  if (guarded.length + history.length === 0) return 0;
  const done = await db.batch([...guarded, ...history]);
  if (done.slice(0, guarded.length).some((r) => (r.meta?.changes ?? 0) === 0)) {
    throw new Error("A customer's option prices were being saved at the same moment, so nothing was changed. Try again.");
  }
  return got.size;
}
