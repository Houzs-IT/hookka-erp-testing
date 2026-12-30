// Undo Cancel on a service order puts back what that cancel took down, and nothing else.
// Real Postgres, whole app, made-up names.
import test from "node:test";
import assert from "node:assert/strict";
import postgres from "postgres";
import { pgTestUrl } from "./_url.mjs";
import { wholeApp } from "./_app.mjs";

const { db, call } = wholeApp();
const run = (sql) => db.raw.exec(sql);
const one = (sql, ...a) => db.raw.prepare(sql).get(...a);

const packing = '[{"deptCode":"PACKING","category":"","minutes":0}]';
const wip = JSON.stringify([{ wipCode: "CORE", wipType: "SOFA_CUSHION", quantity: 1, processes: [{ deptCode: "FOAM", minutes: 10, category: "CAT 1" }], children: [] }]);
run(`
  INSERT INTO customers (id, code, name, is_active, customer_stage, phone, contact_name) VALUES ('c1', 'C-1', 'Shop One', 1, 'ACTIVE', '000', 'Desk');
  INSERT INTO products (id, code, name, category, base_model, size_code, size_label, status, base_price_sen) VALUES
    ('p1', 'PILLOW-X', 'Pillow X', 'ACCESSORY', 'PILLOW-X', '', '', 'ACTIVE', 5000), ('p2', 'PILLOW-Y', 'Pillow Y', 'ACCESSORY', 'PILLOW-Y', '', '', 'ACTIVE', 5000);
  INSERT INTO bom_templates (id, product_code, base_model, l1_processes, wip_components, version_status, effective_from) VALUES
    ('b1', 'PILLOW-X', 'PILLOW-X', '${packing}', '${wip}', 'ACTIVE', '2026-01-01'), ('b2', 'PILLOW-Y', 'PILLOW-Y', '${packing}', '${wip}', 'ACTIVE', '2026-01-01');
  INSERT INTO departments (id, code, name, short_name, sequence, is_production) VALUES ('d2', 'FOAM', 'Foam', 'FOAM', 2, 1), ('d3', 'PACKING', 'Packing', 'PACK', 3, 1);`);

let n = 0;
const ok = (r) => { assert.ok(r.status < 300, `${r.status} ${JSON.stringify(r.body).slice(0, 400)} ${r.errors.join("\n").slice(0, 600)}`); return r.body.data ?? r.body; };
/** A service order for one of each product; `qty` pieces a line. */
async function newOrder(mode, qty = 1) {
  const id = `sc${++n}`;
  run(`INSERT INTO service_cases (id, case_no, source_type, customer_id, customer_name, status, approval_kind, approval_status)
       VALUES ('${id}', 'SC-${id}', 'EXTERNAL', 'c1', 'Shop One', 'OPEN', 'EXCHANGE', 'APPROVED')`);
  const line = (p, c) => ({ productId: p, productCode: c, productName: c, qty, issueSummary: "torn" });
  return ok(await call("POST", "/api/service-orders", { caseId: id, mode, lines: [line("p1", "PILLOW-X"), line("p2", "PILLOW-Y")] })).id;
}
const move = (id, status) => call("PUT", `/api/service-orders/${id}/status`, { status });
const statusOf = (id) => one("SELECT status FROM service_orders WHERE id = ?", id).status;
const ordersOf = (id) => ["p1", "p2"].map((p) => one("SELECT resolution_production_order_id AS po FROM service_order_lines WHERE service_order_id = ? AND product_id = ?", id, p).po);
const po = (id) => { const r = one("SELECT status, pre_cancel_status AS before FROM production_orders WHERE id = ?", id); return [r.status, r.before]; };

test("undo gives each production order the status it had before the cancel", async () => {
  const id = await newOrder("REPRODUCE");
  const [a, b] = ordersOf(id);
  run(`UPDATE production_orders SET status = 'IN_PROGRESS' WHERE id = '${a}'`);
  const stage = statusOf(id);
  const down = await move(id, "CANCELLED");
  ok(down);
  assert.equal(down.body.cascade.posCancelled, 2);
  assert.deepEqual([po(a), po(b)], [["CANCELLED", null], ["CANCELLED", null]]);
  const back = await move(id, stage);
  ok(back);
  assert.equal(back.body.cascade.posRestored, 2);
  assert.deepEqual([po(a), po(b)], [["IN_PROGRESS", null], ["PENDING", null]]);
  // A second round starts clean.
  run(`UPDATE production_orders SET status = 'COMPLETED' WHERE id = '${a}'`);
  ok(await move(id, "CANCELLED"));
  ok(await move(id, stage));
  assert.deepEqual([po(a)[0], po(b)[0]], ["COMPLETED", "PENDING"]);
});

test("undo leaves a production order that was cancelled before the service order was", async () => {
  const id = await newOrder("REPRODUCE");
  const [a, b] = ordersOf(id);
  // One the way the production order's own Cancel leaves it, one from before that column existed.
  run(`UPDATE production_orders SET status = 'CANCELLED', pre_cancel_status = 'IN_PROGRESS' WHERE id = '${a}';
       UPDATE production_orders SET status = 'CANCELLED' WHERE id = '${b}'`);
  const stage = statusOf(id);
  const down = await move(id, "CANCELLED");
  ok(down);
  assert.equal(down.body.cascade.posCancelled, 0);
  const back = await move(id, stage);
  ok(back);
  assert.equal(back.body.cascade.posRestored, 0);
  assert.deepEqual([po(a), po(b)], [["CANCELLED", "IN_PROGRESS"], ["CANCELLED", null]]);
});

test("undo leaves a production order that was reopened and cancelled again on its own", async () => {
  const id = await newOrder("REPRODUCE");
  const [a, b] = ordersOf(id);
  const stage = statusOf(id);
  ok(await move(id, "CANCELLED"));
  ok(await call("POST", `/api/production-orders/${a}/uncancel`, {}));
  ok(await call("POST", `/api/production-orders/${a}/cancel`, {}));
  ok(await move(id, stage));
  assert.deepEqual([po(a), po(b)], [["CANCELLED", "PENDING"], ["PENDING", null]]);
});

/** What `send` answers when it runs into rows someone else has changed and not saved yet. */
async function whileHeld(change, send, waiters = 1) {
  const other = postgres(pgTestUrl(db.database), { max: 1 });
  let said;
  try {
    await other.begin(async (sql) => {
      await change(sql);
      said = send();
      const waiting = "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'";
      for (let i = 0; i < 100; i++) {
        if (one(waiting).n >= waiters) return;
        await new Promise((go) => setTimeout(go, 50));
      }
      assert.fail("the save never waited for the row");
    });
  } finally {
    await other.end();
  }
  return said;
}

test("a production order someone else cancels during the service order's cancel stays cancelled after the undo", async () => {
  const id = await newOrder("REPRODUCE");
  const [a, b] = ordersOf(id);
  const stage = statusOf(id);
  ok(await whileHeld((sql) => sql`UPDATE production_orders SET status = 'CANCELLED', pre_cancel_status = 'PENDING' WHERE id = ${a}`, () => move(id, "CANCELLED")));
  ok(await move(id, stage));
  assert.deepEqual([po(a), po(b)], [["CANCELLED", "PENDING"], ["PENDING", null]]);
});

test("a production order started during the service order's cancel comes back as started", async () => {
  const id = await newOrder("REPRODUCE");
  const [a, b] = ordersOf(id);
  const stage = statusOf(id);
  ok(await whileHeld((sql) => sql`UPDATE production_orders SET status = 'IN_PROGRESS' WHERE id = ${a}`, () => move(id, "CANCELLED")));
  ok(await move(id, stage));
  assert.deepEqual([po(a), po(b)], [["IN_PROGRESS", null], ["PENDING", null]]);
});

test("undo of a cancel from before the status was saved still reopens the production orders", async () => {
  const id = await newOrder("REPRODUCE");
  const [a, b] = ordersOf(id);
  // What the old cancel left: nothing saved anywhere. `b` was cancelled by hand, which does save.
  run(`UPDATE service_orders SET status = 'CANCELLED', pre_cancel_status = 'IN_PRODUCTION' WHERE id = '${id}';
       UPDATE production_orders SET status = 'CANCELLED' WHERE id = '${a}';
       UPDATE production_orders SET status = 'CANCELLED', pre_cancel_status = 'PENDING' WHERE id = '${b}'`);
  ok(await move(id, "IN_PRODUCTION"));
  assert.deepEqual([po(a), po(b)], [["PENDING", null], ["CANCELLED", "PENDING"]]);
});

const stock = () => ["p1", "p2"].map((p) => one("SELECT sum(remaining_qty)::int AS n FROM fg_batches WHERE product_id = ?", p).n);
test("undo of a stock swap takes the stock again, or refuses whole when it has gone", async () => {
  run(`INSERT INTO fg_batches (id, product_id, completed_date, original_qty, remaining_qty, unit_cost_sen) VALUES
    ('f1', 'p1', '2026-12-01', 5, 5, 100), ('f2', 'p2', '2026-12-01', 5, 5, 100)`);
  const id = await newOrder("STOCK_SWAP", 2);
  const stage = statusOf(id);
  assert.deepEqual(stock(), [3, 3]);
  ok(await move(id, "CANCELLED"));
  assert.deepEqual(stock(), [5, 5]);
  const back = await move(id, stage);
  ok(back);
  assert.equal(back.body.cascade.fgReconsumed, 2);
  assert.deepEqual(stock(), [3, 3]);

  ok(await move(id, "CANCELLED"));
  run("UPDATE fg_batches SET remaining_qty = 1 WHERE id = 'f2'");
  const refused = await move(id, stage);
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /PILLOW-Y needs 2, 1 left/);
  assert.doesNotMatch(refused.body.error, /PILLOW-X/);
  assert.equal(statusOf(id), "CANCELLED");
  assert.deepEqual(stock(), [5, 1]);
});

test("two people cancelling at once hand the stock back once", async () => {
  run("UPDATE fg_batches SET remaining_qty = 5");
  const id = await newOrder("STOCK_SWAP");
  const said = await whileHeld(
    (sql) => sql`SELECT id FROM service_orders WHERE id = ${id} FOR UPDATE`,
    () => Promise.all([move(id, "CANCELLED"), move(id, "CANCELLED")]),
    2,
  );
  assert.deepEqual(said.map((r) => r.status).sort(), [200, 409]);
  assert.match(said.find((r) => r.status === 409).body.error, /Someone else just changed/);
  assert.deepEqual(stock(), [5, 5]);
});
