// Migrations do not run on deploy: the first order confirmed after the release
// meets a database without the new tables and must create them itself.
import test from "node:test";
import assert from "node:assert/strict";
import { hasSqlite } from "./_spare-wip-db.mjs";
import { confirm, deadStockApp, deadStockDb, order } from "./_dead-stock-app.mjs";

test("first confirm on a database without the new tables", { skip: !hasSqlite && "needs node:sqlite" }, async () => {
  const db = deadStockDb();
  const mine = "type = 'table' AND (name LIKE 'spare_wip%' OR name LIKE 'work_order%' OR name LIKE 'dead_stock%')";
  const names = () => db.raw.prepare(`SELECT name FROM sqlite_master WHERE ${mine} ORDER BY name`).all().map((r) => r.name);
  const before = names();
  for (const name of before) db.raw.exec(`DROP TABLE ${name}`);
  const errors = [];
  const original = console.error;
  console.error = (...a) => errors.push(a.join(" "));
  let r;
  try {
    order(db, "a");
    r = await confirm(deadStockApp(db), "a");
  } finally {
    console.error = original;
  }
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(errors.filter((e) => /no such table: (spare|work_|dead)/.test(e)), []);
  assert.deepEqual(names(), before);
});
