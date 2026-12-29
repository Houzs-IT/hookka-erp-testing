// An order closed by full payment gets its history line (BUG-2026-12-25-974).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles it on Node 22+.
}
register("./tests/_alias-loader.mjs", pathToFileURL("./"));

const { previewCascadeSOClosed } = await import(pathToFileURL(resolve(process.cwd(), "src/api/routes/invoices.ts")).href);

// Postgres has no sqlite_master: asking for it fails, as it does in production.
function fakeDb({ status = "INVOICED", unpaid = 0 } = {}) {
  return {
    prepare(sql) {
      const stmt = {
        sql,
        args: [],
        bind(...a) {
          stmt.args = a;
          return stmt;
        },
        async first() {
          if (sql.includes("sqlite_master")) throw new Error("relation sqlite_master does not exist");
          if (sql.includes("FROM delivery_orders WHERE id")) return { id: "do-1", salesOrderId: "so-1" };
          if (sql.includes("FROM sales_orders WHERE id")) return { id: "so-1", status };
          if (sql.includes("COUNT(*)")) return { n: unpaid };
          return null;
        },
        // The fake's orders have no production-order rows: the piece rule (order-pieces-out.ts) is tested on Postgres.
        async all() {
          return { results: [] };
        },
      };
      return stmt;
    },
  };
}
const run = (opts, doId = "do-1") => previewCascadeSOClosed(fakeDb(opts), "inv-1", doId, "2026-12-25T00:00:00Z");

test("last invoice paid: the order closes and the history line goes in the same batch", async () => {
  const stmts = await run();
  assert.equal(stmts.length, 2);
  assert.match(stmts[1].sql, /INSERT INTO so_status_changes/);
  assert.deepEqual(stmts[1].args.slice(1, 4), ["so-1", "INVOICED", "CLOSED"]);
});

test("nothing when a sibling is unpaid, the order is closed or cancelled, or there is no delivery order", async () => {
  assert.equal((await run({ unpaid: 1 })).length, 0);
  assert.equal((await run({ status: "CLOSED" })).length, 0);
  assert.equal((await run({ status: "CANCELLED" })).length, 0);
  assert.equal((await run({}, null)).length, 0);
});

test("invoices.ts no longer asks sqlite_master", () => {
  assert.doesNotMatch(readFileSync("src/api/routes/invoices.ts", "utf8"), /sqlite_master/);
});
