// The product price is only a reference (owner 2026-12-31): changing it must
// never move a customer's price. A customer product with an empty price field
// reads the product's price, so before that price changes (and right after a
// product is assigned) this copies the price in force to the customer.
//
// Afterwards every date gives the customer the price it gave before:
//   * nothing of its own: the product's dated prices up to today are copied, with
//     their created_at (it decides between two prices of the same date), and the
//     product's own columns become the customer's columns;
//   * some of its own: only the empty fields are filled, with the price in force
//     today, on the row in force and the later ones.
// A value the customer has is never overwritten. A product price dated in the
// future is never copied. No price at all (empty, 0, no sizes) stays empty.
import { todayYmdMY } from "../../lib/utils";

type Price = { base: number | null; p1: number | null; seats: string | null };
type Row = Record<string, unknown>;

const FIELDS = ["base", "p1", "seats"] as const;
const val = (r: Row, camel: string, snake: string) => r[camel] ?? r[snake] ?? null;
const str = (r: Row, camel: string, snake: string) => String(val(r, camel, snake) ?? "");
const stored = (r: Row): Price => ({
  base: val(r, "basePriceSen", "base_price_sen") as number | null,
  p1: val(r, "price1Sen", "price1_sen") as number | null,
  seats: val(r, "seatHeightPrices", "seat_height_prices") as string | null,
});
const real = (p: Price): Price => ({
  base: Number(p.base) > 0 ? p.base : null,
  p1: Number(p.p1) > 0 ? p.p1 : null,
  seats: p.seats && p.seats.trim() !== "[]" ? p.seats : null,
});
const over = (top: Price, under: Price): Price => ({
  base: top.base ?? under.base,
  p1: top.p1 ?? under.p1,
  seats: top.seats ?? under.seats,
});
const isEmpty = (p: Price) => FIELDS.every((f) => p[f] === null);
const same = (a: Price, b: Price) => FIELDS.every((f) => a[f] === b[f]);
const dateOf = (r: Row) => str(r, "effectiveFrom", "effective_from");
const madeAt = (r: Row) => str(r, "createdAt", "created_at");
const newestFirst = (a: Row, b: Row) =>
  dateOf(b).localeCompare(dateOf(a)) || madeAt(b).localeCompare(madeAt(a));

function groupBy(rows: Row[], camel: string, snake: string): Map<string, Row[]> {
  const out = new Map<string, Row[]>();
  for (const r of rows) {
    const k = str(r, camel, snake);
    const list = out.get(k);
    if (list) list.push(r);
    else out.set(k, [r]);
  }
  return out;
}

async function readIn(db: D1Database, sql: (marks: string) => string, ids: string[]): Promise<Row[]> {
  const out: Row[] = [];
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    const res = await db
      .prepare(sql(part.map(() => "?").join(",")))
      .bind(...part)
      .all<Row>();
    out.push(...(res.results ?? []));
  }
  return out;
}

/**
 * Pin the price in force for every customer of these products, or only for the
 * assignments in `onlyIds`. Throws when it cannot: the caller must not go on to
 * change the product price then. Returns how many dated prices were copied.
 */
export async function freezeCustomerPrices(
  db: D1Database,
  productIds: string[],
  onlyIds?: string[],
): Promise<number> {
  const pids = [...new Set(productIds.filter(Boolean))];
  if (pids.length === 0 || onlyIds?.length === 0) return 0;
  const only = onlyIds && new Set(onlyIds);
  const assigned = (await readIn(db, (marks) => `SELECT * FROM customer_products WHERE productId IN (${marks})`, pids)).filter(
    (r) => !only || only.has(String(r.id)),
  );
  if (assigned.length === 0) return 0;

  const used = [...new Set(assigned.map((r) => str(r, "productId", "product_id")))];
  const [products, productRows, customerRows] = await Promise.all([
    readIn(db, (marks) => `SELECT * FROM products WHERE id IN (${marks})`, used),
    readIn(db, (marks) => `SELECT * FROM product_prices WHERE productId IN (${marks})`, used),
    readIn(db, (marks) => `SELECT * FROM customer_product_prices WHERE customerProductId IN (${marks})`, assigned.map((r) => String(r.id))),
  ]);
  const productById = new Map(products.map((p) => [String(p.id), p]));
  const datedOfProduct = groupBy(productRows, "productId", "product_id");
  const datedOfCustomer = groupBy(customerRows, "customerProductId", "customer_product_id");
  const today = todayYmdMY();
  const writes: D1PreparedStatement[] = [];
  let copied = 0;

  for (const cp of assigned) {
    const pid = str(cp, "productId", "product_id");
    const product = productById.get(pid);
    if (!product) continue;
    const onProduct = stored(product);
    const productDated = (datedOfProduct.get(pid) ?? []).filter((r) => dateOf(r) <= today).sort(newestFirst);
    const priceToday = real(productDated[0] ? over(stored(productDated[0]), onProduct) : onProduct);
    const own = stored(cp);
    const ownDated = (datedOfCustomer.get(String(cp.id)) ?? []).sort(newestFirst);

    // The columns answer for every date before the first dated price.
    let columns = own;
    if (isEmpty(own)) {
      const firstOwn = ownDated.at(-1);
      const before = productDated.filter((r) => !firstOwn || dateOf(r) < dateOf(firstOwn));
      const prices = before.map((r) => real(over(stored(r), onProduct)));
      if (prices.some((p) => !isEmpty(p))) {
        before.forEach((r, i) => {
          const p = prices[i];
          writes.push(
            db
              .prepare(
                `INSERT INTO customer_product_prices
                   (id, customerProductId, basePriceSen, price1Sen, seatHeightPrices,
                    effectiveFrom, notes, createdBy, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .bind(
                `cpp-${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
                String(cp.id), p.base, p.p1, p.seats, dateOf(r),
                r.notes ? `Copied from the product price: ${r.notes}` : "Copied from the product price",
                null, madeAt(r),
              ),
          );
          copied += 1;
        });
      }
      columns = real(onProduct);
    } else if (ownDated.length === 0) {
      columns = over(own, priceToday);
    }
    if (!same(columns, own)) {
      writes.push(
        db
          .prepare("UPDATE customer_products SET basePriceSen = ?, price1Sen = ?, seatHeightPrices = ? WHERE id = ?")
          .bind(columns.base, columns.p1, columns.seats, String(cp.id)),
      );
    }

    const inForce = ownDated.find((r) => dateOf(r) <= today);
    for (const r of ownDated) {
      if (r !== inForce && dateOf(r) <= today) continue;
      const now = stored(r);
      const filled = over(now, priceToday);
      if (same(filled, now)) continue;
      writes.push(
        db
          .prepare("UPDATE customer_product_prices SET basePriceSen = ?, price1Sen = ?, seatHeightPrices = ? WHERE id = ?")
          .bind(filled.base, filled.p1, filled.seats, String(r.id)),
      );
    }
  }
  for (let i = 0; i < writes.length; i += 50) await db.batch(writes.slice(i, i + 50));
  return copied;
}
