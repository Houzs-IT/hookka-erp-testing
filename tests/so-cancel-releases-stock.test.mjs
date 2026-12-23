// ---------------------------------------------------------------------------
// so-cancel-releases-stock.test.mjs — cancelling a customer order hands the
// stock it took back to stock (BUG-2026-12-02-702).
//
// Before: the cancel cascade cancelled every production order under the SO,
// including stock pieces transferred to it on confirm, and wrote no RELEASE.
// The piece was lost from stock and the ledger still showed it allocated.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles it on newer Node.
}
register("./tests/_alias-loader.mjs", pathToFileURL("./"));

const { cascadeSOStatusToPOs } = await import(
  pathToFileURL(resolve(process.cwd(), "src/api/routes/sales-orders/_helpers.ts")).href
);

const HELD = { id: "po-stock", poNo: "SOH-2612-001-01", status: "PENDING" };
const OWN = { id: "po-own", poNo: "SO-2612-002-01", status: "PENDING" };

function fakeDb() {
  const rowsFor = (q) => {
    if (q.includes("FROM production_orders WHERE salesOrderId = ?")) return [HELD, OWN];
    if (q.includes("WHERE is_stock = TRUE")) {
      return [{ id: HELD.id, poNo: HELD.poNo, product_code: "1007-(Q)", quantity: 1,
        stock_origin_so_id: "so-stock", status: "PENDING", current_department: "FAB_CUT" }];
    }
    if (q.includes("SELECT companySOId FROM sales_orders")) return [{ companySOId: "SOH-2612-001" }];
    return [];
  };
  return {
    prepare(sql) {
      const q = sql.replace(/\s+/g, " ").trim();
      const mk = (args) => ({
        sql: q,
        args,
        bind: (...a) => mk(a),
        async run() { return { success: true }; },
        async all() { return { results: rowsFor(q, args) }; },
        async first() { return rowsFor(q, args)[0] ?? null; },
      });
      return mk([]);
    },
    async batch(stmts) { return stmts.map(() => ({ success: true })); },
    async exec() { return { count: 0 }; },
  };
}

test("SO cancel returns its stock piece to stock and cancels only its own PO", async () => {
  const r = await cascadeSOStatusToPOs(fakeDb(), "so-cust", "CANCELLED", "IN_PRODUCTION", "t", {
    orgId: "hookka", actor: { id: null, name: null },
  });
  const s = r.statements;

  const home = s.find((x) => x.sql.startsWith("UPDATE production_orders SET salesOrderId"));
  assert.ok(home, "ownership goes back to the stock order");
  assert.equal(home.args[0], "so-stock");
  assert.equal(home.args.at(-1), HELD.id);

  const release = s.find((x) => x.sql.startsWith("INSERT INTO stock_allocations"));
  assert.ok(release, "a RELEASE row is written");
  assert.equal(release.args[2], "RELEASE");
  assert.equal(release.args[6], "so-cust");

  const cancelled = s
    .filter((x) => x.sql.includes("SET status = 'CANCELLED'"))
    .map((x) => x.args.at(-1));
  assert.deepEqual(cancelled, [OWN.id]);
  assert.match(r.actions.join(" "), /Returned 1 stock piece\(s\) to stock: SOH-2612-001-01/);
});

test("a held stock piece's completed work does not block the cancel", () => {
  const src = readFileSync(resolve(process.cwd(), "src/api/routes/sales-orders.ts"), "utf8");
  const pre = src.slice(src.indexOf("Cannot cancel: completed work") - 2000, src.indexOf("Cannot cancel: completed work"));
  assert.match(pre, /AND NOT \(po\.is_stock = TRUE AND po\.stock_origin_so_id IS NOT NULL/);
});
