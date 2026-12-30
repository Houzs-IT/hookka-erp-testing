// A finished card takes its material from the parts list. Every line of the list was a
// question of its own, one after the other: 132 of the 321 trips of one sewing sticker.
import test from "node:test";
import assert from "node:assert/strict";
import { breakable, openFactory, WAYS } from "./_scan-whole.mjs";
import { all } from "../_work-order-db.mjs";
import { ensureComponentBomTable } from "../../src/api/lib/component-bom.ts";
import { computeRequiredLines, loadBomResolveCache } from "../../src/api/lib/po-cost-cascade.ts";

const asksFor = (line, what) => line.log.filter((sql) => what.test(sql)).length;

test("one sticker for four cards reads the parts list once", async () => {
  const db = openFactory();
  await ensureComponentBomTable(db); // once a process, and it forgets what was read
  const { go } = await WAYS["the sewing sticker"](db);
  const line = breakable(db);
  line.reset();
  assert.equal((await go()).status, 200);
  assert.ok(asksFor(line, /FROM raw_materials/) <= 3, `${asksFor(line, /FROM raw_materials/)} trips for the materials`);
  assert.equal(asksFor(line, /SELECT id, wip_components FROM bom_templates/), 1);
  assert.ok(asksFor(line, /INSERT INTO cost_ledger/) > 0, "it did take material");
});

// Before anything is saved a scan needs the order, the card, the worker, their day and the
// steps before this one; afterwards the order once more for the phone. Each was a trip.
test("what a scan has to know is asked together, before and after", async () => {
  for (const way of ["a schedule barcode", "the sticker of a whole department", "the sewing sticker"]) {
    const db = openFactory();
    const { go } = await WAYS[way](db);
    const line = breakable(db);
    line.reset();
    assert.equal((await go()).status, 200, way);
    const alone = (what) => asksFor(line, what);
    assert.equal(alone(/^\s*SELECT po_id FROM dead_stock_orders WHERE po_id = /), 0, `${way}: dead stock asked alone`);
    assert.equal(alone(/^\s*SELECT .* FROM worker_tokens/s) + alone(/^\s*SELECT .* FROM attendance_records/s), 0, `${way}: the worker asked alone`);
    const first = line.log.findIndex((sql) => /FROM production_orders WHERE id = /.test(sql));
    assert.match(line.log[first], /dead_stock_orders/, `${way}: the first question holds them all`);
    assert.match(line.log[first], /FROM workers/);
    const last = line.log.findLastIndex((sql) => /FROM production_orders WHERE id = /.test(sql));
    assert.match(line.log[last], /FROM job_cards/, `${way}: the order and its cards for the phone`);
    assert.match(line.log[last], /production_lead_times_history/);
  }
});

test("asked together, the lines are the same as from the whole tables", async () => {
  const db = openFactory();
  await WAYS["the sewing sticker"](db);
  // By its second code too. (By name Postgres refuses the question: known-sql-faults.json.)
  const [row] = all(db, "SELECT id, wip_components AS w FROM bom_templates WHERE product_code = '5531-2A(LHF)'");
  const tree = JSON.parse(row.w);
  const named = tree.flatMap(function walk(n) { return [...(n.processes.length ? [n] : []), ...n.children.flatMap(walk)]; });
  assert.ok(named.length > 2);
  named[0].materials = [{ code: "STUFF", inventoryCode: "NOT-THERE", name: "Second", qty: 2, wastePct: 10 }];
  db.raw.prepare("UPDATE bom_templates SET wip_components = ? WHERE id = ?").run(JSON.stringify(tree), row.id);
  const po = await db.prepare("SELECT * FROM production_orders LIMIT 1").first();
  const lines = await computeRequiredLines(db, po);
  assert.deepEqual(lines, await computeRequiredLines(db, po, { cache: await loadBomResolveCache(db) }));
  assert.ok(lines.length > 2);
  assert.equal(lines.find((l) => l.name === "Second").rm.id, "rm9");
});
