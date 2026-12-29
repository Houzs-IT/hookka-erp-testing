// The order list with the archive, on the live tables. The archive keeps the columns it
// was made with, so `SELECT *` on both sides stopped with "each UNION query must have the
// same number of columns" (BUG-2026-12-29-195911).
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";

const { db, call } = wholeApp();
for (const [t, id, day] of [["", "so-new", "2026-12-20"], ["_archive", "so-old", "2025-01-05"]]) {
  db.raw.prepare(`INSERT INTO sales_orders${t} (id, company_so_id, customer_id, customer_name, status, created_at, updated_at) VALUES (?, ?, 'c1', 'Shop One', 'CLOSED', ?, ?)`).run(id, id.toUpperCase(), day, day);
  db.raw.prepare(`INSERT INTO sales_order_items${t} (id, sales_order_id, line_no, product_code, product_name, quantity) VALUES (?, ?, 1, 'STOOL-A', 'Stool', 1)`).run(`i-${id}`, id);
}

for (const query of ["includeArchive=true", "includeArchive=true&page=1&limit=20", "includeArchive=true&isServiceOrder=all&page=1&limit=20&search=SO-OLD"]) {
  test(`?${query} finds the archived order with its line`, async () => {
    const { status, body } = await call("GET", `/api/sales-orders?${query}`);
    assert.equal(status, 200, JSON.stringify(body).slice(0, 300));
    const old = body.data.find((o) => o.id === "so-old");
    assert.ok(old, JSON.stringify(body.data.map((o) => o.id)));
    assert.equal(old.items.length, 1);
    if (!query.includes("search")) assert.ok(body.data.some((o) => o.id === "so-new"));
  });
}

test("without it the archive stays out", async () => {
  const { body } = await call("GET", "/api/sales-orders?page=1&limit=20");
  assert.deepEqual(body.data.map((o) => o.id), ["so-new"]);
});
