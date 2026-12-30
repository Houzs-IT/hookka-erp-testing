// One day of the office and the floor through the real app on real Postgres, with
// the foreign keys and required columns of the real tables: purchase order, goods
// received, sales order and its lists, stock entries, notices, a punch, a
// delivery and its invoice. Made-up names and prices.
import { termDueDate } from "../../src/lib/overdue-lock.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { SQL_ERROR, wholeApp, WORKER } from "./_app.mjs";

const { db, call } = wholeApp();
const one = (sql, ...a) => db.raw.prepare(sql).get(...a);
const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
const ym = today.slice(2, 4) + today.slice(5, 7);
db.raw.exec(`
  INSERT INTO customers (id, code, name, is_active, credit_limit_sen, customer_stage, phone, contact_name) VALUES ('c1', 'C-1', 'Shop One', 1, 100000000, 'ACTIVE', '000', 'Desk');
  INSERT INTO delivery_hubs (id, customer_id, code, short_name, state, address, is_default) VALUES ('h1', 'c1', 'H1', 'Main', 'Johor', 'Test Road 1', 1);
  INSERT INTO products (id, code, name, category, base_model, size_code, size_label, status, base_price_sen) VALUES ('p1', 'PILLOW-X', 'Pillow X', 'ACCESSORY', 'PILLOW-X', '', '', 'ACTIVE', 5000);
  INSERT INTO bom_templates (id, product_code, base_model, l1_processes, wip_components, version_status, effective_from) VALUES ('b1', 'PILLOW-X', 'PILLOW-X', '[{"deptCode":"PACKING","category":"","minutes":0}]',
    '[{"wipCode":"PILLOW-X","wipType":"SOFA_CUSHION","quantity":1,"processes":[{"deptCode":"WEBBING","minutes":10,"category":"CAT 1"}],"children":[]}]', 'ACTIVE', '2026-01-01');
  INSERT INTO suppliers (id, code, name, status, is_active) VALUES ('s1', 'S-1', 'Supplier One', 'ACTIVE', 1);
  INSERT INTO raw_materials (id, item_code, description, item_group, base_uom, balance_qty, status, is_active) VALUES ('rm1', 'WEB', 'Webbing', 'S.WEBB', 'MTR', 0, 'ACTIVE', 1);
  INSERT INTO departments (id, code, name, short_name, sequence, is_production) VALUES ('d1', 'WEBBING', 'Webbing', 'WEB', 1, 1), ('d2', 'PACKING', 'Packing', 'PACK', 2, 1);
  INSERT INTO workers (id, emp_no, name, status, department_id, department_code, basic_salary_sen, join_date, working_hours_per_day, working_days_per_month) VALUES ('w1', 'E1', 'Worker One', 'ACTIVE', 'd1', 'WEBBING', 200000, '2020-01-01', 9, 26);
  INSERT INTO worker_tokens (token, worker_id) VALUES ('phone-test-token', 'w1');
  INSERT INTO rack_locations (id, rack) VALUES ('r1', 'A1');`);

/** The answer's data; fails with everything the server said when it is not `status`, or when the database refused something. */
const ok = (r, ...status) => {
  const said = `${r.status} ${JSON.stringify(r.body).slice(0, 700)}\n${r.errors.join("\n").slice(0, 2500)}`;
  assert.ok((status.length ? status : [200, 201]).includes(r.status), said);
  assert.deepEqual(r.errors.filter((e) => SQL_ERROR.test(e)), [], said);
  return r.body?.data ?? r.body;
};

test("a purchase order, received in two parts", async () => {
  const po = ok(await call("POST", "/api/purchase-orders", {
    supplierId: "s1", supplierName: "Supplier One", status: "SUBMITTED",
    items: [{ materialCategory: "WEBBING", materialCode: "WEB", materialName: "Webbing", quantity: 10, unitPriceSen: 150, unit: "MTR" }],
  }));
  assert.equal(po.poNo, `PO-${ym}-001`);
  for (const [n, qty] of [[1, 4], [2, 6]]) {
    const grn = ok(await call("POST", "/api/grn", {
      poId: po.id, arrival_state: "ARRIVED", receivedBy: "Office", supplierDoNo: `D${n}`,
      items: [{ poItemIndex: 0, poItemId: po.items[0].id, receivedQty: qty, acceptedQty: qty, rejectedQty: 0, rejectionReason: null }],
    }));
    assert.equal(grn.grnNumber, `GRN-${ym}-00${n}`);
  }
  assert.equal(one("SELECT balance_qty AS q FROM raw_materials WHERE id = 'rm1'").q, 10);
  assert.equal(one("SELECT status AS s FROM purchase_orders").s, "RECEIVED");
  for (const p of ["/api/purchase-orders?page=1&limit=20&search=web", "/api/purchase-orders/stats", "/api/grn?page=1&limit=20&search=GRN", "/api/grn/stats"]) ok(await call("GET", p));
});

test("a sales order is made, confirmed, found by every filter and counted", async () => {
  const so = ok(await call("POST", "/api/sales-orders", {
    customerId: "c1", customerPOId: "PO-9", customerState: "Johor", customerDeliveryDate: "2030-02-01",
    items: [{ productId: "p1", productCode: "PILLOW-X", productName: "Pillow X", itemCategory: "ACCESSORY", quantity: 2, unitPriceSen: 5000, basePriceSen: 5000 }],
  }));
  const id = so.id ?? so.salesOrder?.id;
  assert.equal(one("SELECT company_so_id AS n FROM sales_orders").n, `SO-${ym}-001`);
  ok(await call("POST", `/api/sales-orders/${id}/confirm`, {}));
  ok(await call("GET", `/api/sales-orders/${id}`));
  const filters = ["", "&status=CONFIRMED", "&status=CONFIRMED,IN_PRODUCTION", "&search=shop", "&customerId=c1", "&company=HOOKKA", "&category=ACCESSORY", `&from=${today}&to=${today}`, "&ddFrom=2030-01-01&ddTo=2030-03-01",
    "&statusIs=CONFIRMED,IN_PRODUCTION", "&scope=open", "&tab=CONFIRMED", "&minSen=1&maxSen=99999999", "&expFrom=2020-01-01&expTo=2099-01-01", `&filter=late-to-customer&period=${today.slice(0, 7)}`,
    "&sort=expectedDD:asc", "&sort=orderDate:desc", "&sort=customer:asc", "&sort=amount:desc"];
  for (const f of filters) {
    ok(await call("GET", `/api/sales-orders?page=1&limit=20${f}`));
    ok(await call("GET", `/api/sales-orders/stats?x=1${f}`));
  }
  assert.equal(ok(await call("GET", "/api/sales-orders?page=1&limit=20&search=shop")).length, 1);
  assert.equal(ok(await call("GET", "/api/sales-orders?page=2&limit=20")).length, 0);
});

test("the order is delivered and billed", async () => {
  db.raw.exec("UPDATE production_orders SET status = 'COMPLETED', stocked_in = 1; UPDATE job_cards SET status = 'COMPLETED', completed_date = '2026-01-05'; UPDATE sales_orders SET status = 'READY_TO_SHIP'");
  const pos = db.raw.prepare("SELECT id, quantity FROM production_orders").all();
  assert.ok(pos.length > 0, "confirming made a production order");
  const made = ok(await call("POST", "/api/delivery-orders", { productionOrderIds: pos.map((p) => p.id), deliveryDate: today, driverName: "Driver" }));
  assert.equal(made.doNo, `DO-${ym}-001`);
  ok(await call("PUT", `/api/delivery-orders/${made.id}`, { status: "LOADED" }));
  db.raw.exec("UPDATE customers SET credit_terms = 'NET60' WHERE id = 'c1'");
  ok(await call("PUT", `/api/delivery-orders/${made.id}`, { status: "DELIVERED" }));
  for (const p of ["/api/delivery-orders?page=1&limit=20&search=DO", "/api/delivery-orders/stats", `/api/delivery-orders/${made.id}`]) ok(await call("GET", p));
  // What the driver's "returned" tick and the office's New return both read first.
  assert.equal(ok(await call("GET", `/api/delivery-returns/do-items?doId=${made.id}`)).length, pos.length);
  // Delivering bills by itself; a second bill for the same delivery is refused.
  if (!one("SELECT id FROM invoices")) ok(await call("POST", "/api/invoices", { deliveryOrderId: made.id }));
  else assert.ok([400, 409].includes((await call("POST", "/api/invoices", { deliveryOrderId: made.id })).status));
  assert.equal(one("SELECT invoice_no AS n FROM invoices").n, `INV-${ym}-001`);
  const bill = one("SELECT invoice_date AS d, due_date AS due FROM invoices");
  assert.equal(bill.due, termDueDate(bill.d, "NET60"), "due by the customer's credit term");
  for (const p of ["/api/invoices?page=1&limit=20&search=INV", "/api/invoices/stats", `/api/invoices/${one("SELECT id FROM invoices").id}`]) ok(await call("GET", p));
});

test("finished orders come a page at a time, with and without a finished day", async () => {
  const pos = db.raw.prepare("SELECT id FROM production_orders ORDER BY id").all().map((p) => p.id);
  assert.equal(pos.length, 2);
  db.raw.prepare("UPDATE production_orders SET status = 'COMPLETED', completed_date = '2026-01-05' WHERE id = ?").run(pos[0]);
  db.raw.prepare("UPDATE production_orders SET status = 'CANCELLED', completed_date = NULL WHERE id = ?").run(pos[1]);
  for (const q of ["fields=minimal&cards=overview", "fields=minimal&dept=WEBBING", "fields=minimal&cat=ACCESSORY&dueFrom=2020-01-01&dueTo=2099-01-01", "fields=minimal&includeArchive=true"]) {
    const page = async (more) => {
      const r = await call("GET", `/api/production-orders?${q}&history=1&limit=1${more}`);
      ok(r);
      return r.body;
    };
    const first = await page("");
    assert.deepEqual(first.data.map((o) => o.id), [pos[1]], `${q}: cancelled today comes before finished in January`);
    const second = await page(`&before=${encodeURIComponent(first.nextCursor)}`);
    // The cancelled one changed a moment ago, so it comes along again.
    assert.deepEqual(second.data.map((o) => o.id), [pos[1], pos[0]], q);
    assert.equal(second.nextCursor, null, q);
  }
});

test("one stock entry and the history list", async () => {
  ok(await call("POST", "/api/stock-adjustments", { type: "RM", itemId: "rm1", direction: "IN", quantity: 3, qtyDelta: 3, unitCostSen: 150, reason: "FOUND", notes: "" }));
  const list = ok(await call("GET", "/api/stock-adjustments"));
  assert.equal(list[0].adjNo, `ADJ-${ym}-001`);
  assert.equal(one("SELECT balance_qty AS q FROM raw_materials WHERE id = 'rm1'").q, 13);
});

test("notices: the bell, the badge counts, and a worker's current and past announcements", async () => {
  db.raw.exec(`INSERT INTO notifications (id, type, title, severity, is_read, org_id, user_id, created_at) VALUES ('n1', 'ORDER', 'First', 'INFO', 0, 'hookka', 'u1', '2026-01-01T00:00:00Z'), ('n2', 'ORDER', 'Second', 'INFO', 1, 'hookka', NULL, '2026-01-02T00:00:00Z')`);
  for (const q of ["", "?limit=50", "?isRead=false&limit=5", "?isRead=true", "?type=ORDER&limit=5"]) ok(await call("GET", `/api/notifications${q}`));
  ok(await call("PUT", "/api/notifications", { ids: ["n1"] }));
  assert.equal(ok(await call("GET", "/api/notifications?isRead=false&limit=50")).length, 0);
  ok(await call("GET", "/api/shell/badges"));
  for (const more of [{}, { targetDeptCodes: ["WEBBING"] }, { targetWorkerIds: ["w1"] }, { expiresAt: "2099-01-01" }]) ok(await call("POST", "/api/announcements", { title: "Notice", body: "Text", ...more }));
  db.raw.exec("INSERT INTO announcements (id, org_id, title, body, is_active, expires_at) VALUES ('old', 'hookka', 'Old', 'Gone', 1, '2020-01-01T00:00:00Z')");
  for (const q of ["", "?past=1", "?history=1", "?scope=all"]) {
    const list = ok(await call("GET", `/api/worker/announcements${q}`, undefined, WORKER));
    if (q === "") assert.equal(list.length, 4, "the four that are running");
  }
  ok(await call("GET", "/api/announcements"));
});

test("a worker punches in and out; the lists come without the photos", async () => {
  const at = { lat: 1.5, lng: 103.5, photo: `data:image/jpeg;base64,${"A".repeat(2000)}` };
  const inn = ok(await call("POST", "/api/worker/clock", { action: "CLOCK_IN", ...at }, WORKER));
  assert.equal(inn.date, today);
  ok(await call("POST", "/api/worker/dept-scan", { departmentCode: "WEBBING", deptCode: "WEBBING" }, WORKER));
  ok(await call("GET", "/api/worker/today", undefined, WORKER));
  const out = ok(await call("POST", "/api/worker/clock", { action: "CLOCK_OUT", ...at }, WORKER));
  assert.ok(out.clockOut);
  const list = await call("GET", `/api/attendance?from=${today}&to=${today}`);
  const [row] = ok(list);
  assert.equal(row.employeeId, "w1");
  assert.doesNotMatch(JSON.stringify([list.body, inn, out]), /AAAAAAAAAA/);
  ok(await call("GET", `/api/worker/history?from=${today}&to=${today}`, undefined, WORKER));
});

test("the driver ticks one of two lines as returned: a return is made and only the other line is billed", async () => {
  const line = (quantity, unitPriceSen) => ({ productId: "p1", productCode: "PILLOW-X", productName: "Pillow X", itemCategory: "ACCESSORY", quantity, unitPriceSen, basePriceSen: unitPriceSen });
  const so = ok(await call("POST", "/api/sales-orders", { customerId: "c1", customerPOId: "PO-10", customerState: "Johor", customerDeliveryDate: "2030-02-01", items: [line(2, 5000), line(1, 7000)] }));
  const id = so.id ?? so.salesOrder?.id;
  ok(await call("POST", `/api/sales-orders/${id}/confirm`, {}));
  db.raw.prepare("UPDATE production_orders SET status = 'COMPLETED', stocked_in = 1 WHERE sales_order_id = ?").run(id);
  db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED', completed_date = '2026-01-05' WHERE production_order_id IN (SELECT id FROM production_orders WHERE sales_order_id = ?)").run(id);
  db.raw.prepare("UPDATE sales_orders SET status = 'READY_TO_SHIP' WHERE id = ?").run(id);
  const pos = db.raw.prepare("SELECT id, quantity FROM production_orders WHERE sales_order_id = ? ORDER BY line_no DESC, po_no").all(id);
  assert.deepEqual(pos.map((p) => p.quantity), [1, 1, 1], "one production order a piece, the second line first");
  const made = ok(await call("POST", "/api/delivery-orders", { productionOrderIds: pos.map((p) => p.id), deliveryDate: today, driverName: "Driver" }));
  ok(await call("PUT", `/api/delivery-orders/${made.id}`, { status: "LOADED" }));
  const { token } = ok(await call("GET", `/api/delivery-orders/${made.id}/qr-token`));
  const res = ok(await call("POST", `/api/public/do-qr/${token}/advance`, { action: "DELIVER", returnItems: { [made.id]: [pos[0].id] } }, {}));
  assert.deepEqual([res.done, res.failed], [1, 0]);
  assert.equal(one("SELECT return_no AS n FROM delivery_returns WHERE delivery_order_id = ?", made.id)?.n, `DR-${ym}-001`);
  assert.deepEqual(db.raw.prepare("SELECT production_order_id AS po, quantity AS q FROM delivery_return_items").all(), [{ po: pos[0].id, q: 1 }]);
  assert.equal(one("SELECT subtotal_sen AS s FROM invoices WHERE delivery_order_id = ?", made.id)?.s, 2 * 5000);
});

test("the assistant's answers that Postgres used to refuse", async () => {
  const { runTool } = await import("../../src/api/lib/assistant-tools.ts");
  db.raw.exec("INSERT INTO fabrics (id, code, name, category) VALUES ('f1', 'FAB-1', 'Fabric One', 'B.M-FABR')");
  const ask = async (name, args) => {
    const tools = new Hono();
    tools.get("/", async (c) => {
      c.set("DB", db); c.set("orgId", "hookka"); c.set("userId", "u1"); c.set("userRole", "SUPER_ADMIN");
      return c.json(await runTool(c, name, args));
    });
    const r = await (await tools.request("/", {}, {})).json();
    assert.ok(r.ok && !r.result.error, JSON.stringify(r));
    return r.result;
  };
  db.raw.exec("UPDATE sales_order_items SET fabric_code = 'FAB-1'; UPDATE sales_orders SET status = 'CONFIRMED'");
  assert.equal((await ask("get_fabric", { code: "FAB-1" })).activeSalesOrders.length, 2);
  assert.match(JSON.stringify(await ask("find_employee", { query: "worker" })), /Worker One/);
  assert.match(JSON.stringify(await ask("get_dashboard_kpis", {})), /Shop One/);
});

test("older records of the capped lists: found by search, paged past 500, counted", async () => {
  const at = "to_char(timestamp '2025-01-01' + n * interval '1 minute', 'YYYY-MM-DD\"T\"HH24:MI:SS.000\"Z\"')";
  db.raw.exec(`
    INSERT INTO service_cases (id, case_no, source_type, customer_id, customer_name, status, external_ref, created_at)
      SELECT 'old-case-' || n, 'SC-OLD-' || n, 'EXTERNAL', 'c1', 'Shop One', 'OPEN', 'Ref ' || n, ${at} FROM generate_series(1, 501) n;
    INSERT INTO service_orders (id, service_order_no, case_id, source_type, source_id, source_no, customer_id, customer_name, status, created_at)
      SELECT 'old-svc-' || n, 'SVC-OLD-' || n, 'old-case-' || n, 'SO', 'x', 'SO-OLD-' || n, 'c1', 'Shop One', 'OPEN', CASE WHEN n > 1 THEN ${at} END FROM generate_series(1, 501) n;
    INSERT INTO delivery_returns (id, org_id, return_no, do_no, customer_name, status, created_at)
      SELECT 'old-dr-' || n, 'hookka', 'DR-OLD-' || n, 'DO-OLD-' || n, 'Shop One', 'OPEN', CASE WHEN n > 1 THEN ${at} END FROM generate_series(1, 501) n;
    INSERT INTO stock_adjustments (id, org_id, type, item_id, item_code, item_name, qty_delta, direction, reason, adjusted_at)
      SELECT 'old-adj-' || n, 'hookka', 'RM', 'rm1', 'WEB', 'Webbing', 1, 'IN', 'FOUND', ${at} FROM generate_series(1, 501) n;`);
  for (const [list, table, q] of [["service-cases", "service_cases", "sc-old-1"], ["service-orders", "service_orders", "so-old-1"], ["delivery-returns", "delivery_returns", "do-old-1"], ["stock-adjustments", "stock_adjustments", null]]) {
    const all = db.raw.prepare(`SELECT id FROM ${table}`).all().length;
    const seen = [];
    for (let more = ""; more !== null; ) {
      const r = await call("GET", `/api/${list}${more}`);
      seen.push(...ok(r).map((x) => x.id));
      more = r.body.nextCursor ? `?before=${encodeURIComponent(r.body.nextCursor)}` : null;
    }
    assert.equal(seen.length, all, list);
    assert.equal(new Set(seen).size, all, `${list}: each record once`);
    assert.match(seen.at(-1), /^old-[a-z]+-1$/, `${list}: the oldest comes last`);
    if (!q) continue;
    assert.ok(ok(await call("GET", `/api/${list}?q=${q}`)).some((x) => /^old-[a-z]+-1$/.test(x.id)), `${list}: found`);
    const counts = ok(await call("GET", `/api/${list}/counts`));
    assert.equal(counts.all ?? counts.open + counts.inService + counts.closed, all, `${list}: counted`);
  }
  ok(await call("GET", "/api/service-cases/counts?period=2025-01"));
  assert.equal(ok(await call("GET", "/api/service-cases?q=ref%20501")).length, 1);
  assert.equal(ok(await call("GET", "/api/stock-adjustments?from=2025-01-01&to=2025-01-01")).length, 500);
  assert.equal(ok(await call("GET", "/api/stock-adjustments?from=2025-01-02&to=2025-01-02")).length, 0);
});
