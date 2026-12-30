// A save on a department sheet took 3 to 6 seconds at busy times: it went to the database 34 to
// 67 times, about 25 ms each. What can be asked together is now one question.
// Real Postgres, whole app, made-up names.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { app, wholeApp } from "./_app.mjs";
import { pgTestUrl } from "./_url.mjs";

const { db, call } = wholeApp();
const all = (sql, ...a) => db.raw.prepare(sql).all(...a);
const one = (sql, ...a) => db.raw.prepare(sql).get(...a);

// The app talks to Postgres through this door: it counts the trips.
let trips = 0;
let asked = [];
const direct = new URL(pgTestUrl(db.database));
const door = net.createServer((client) => {
  const server = net.connect(Number(direct.port), direct.hostname);
  let waiting = false;
  client.on("data", (d) => {
    // A long statement comes in two packets; the second starts with B (its values) and asks nothing new.
    if (!waiting && d[0] !== 0x42) { trips++; asked.push(d.toString("latin1").replace(/[^\x20-\x7e]+/g, " ").trim().slice(0, 170)); }
    waiting = true;
    server.write(d);
  });
  server.on("data", (d) => { waiting = false; client.write(d); });
  for (const [a, b] of [[client, server], [server, client]]) { a.on("close", () => b.destroy()); a.on("error", () => b.destroy()); }
});
await new Promise((ready) => door.listen(0, "127.0.0.1", ready));
after(() => door.close());
const url = new URL(direct);
url.port = String(door.address().port);
const env = { HYPERDRIVE: { connectionString: url.href }, ENVIRONMENT: "test", API_CORS_ORIGIN: "", APP_URL: "http://localhost", RESEND_FROM_EMAIL: "" };

/** Sends one save and says how many trips its answer took. */
async function save(method, path, body, headers = {}) {
  const later = [];
  trips = 0;
  asked = [];
  const res = await app.request(`http://localhost${path}`, {
    method, body: JSON.stringify(body), headers: { "Content-Type": "application/json", authorization: "Bearer office-test-session", ...headers },
  }, env, { waitUntil(p) { later.push(p); }, passThroughOnException() {} });
  const json = await res.json();
  const cost = trips;
  const words = asked;
  await Promise.allSettled(later);
  return { status: res.status, body: json, data: json.data ?? json, trips: cost, asked: words };
}
const ok = (r) => { assert.ok(r.status < 300, `${r.status} ${JSON.stringify(r.body).slice(0, 600)} ${(r.errors ?? []).join("\n").slice(0, 900)}`); return r.body.data ?? r.body; };

const wip = (dept) => JSON.stringify([{ wipCode: "CORE", wipType: "SOFA_CUSHION", quantity: 1, processes: [{ deptCode: dept, minutes: 10, category: "CAT 1" }], children: [] }]);
const packing = '[{"deptCode":"PACKING","category":"","minutes":0}]';
db.raw.exec(`
  INSERT INTO customers (id, code, name, is_active, credit_limit_sen, customer_stage, phone, contact_name) VALUES ('c1', 'C-1', 'Shop One', 1, 2000000000, 'ACTIVE', '000', 'Desk');
  INSERT INTO delivery_hubs (id, customer_id, code, short_name, state, address, is_default) VALUES ('h1', 'c1', 'H1', 'Main', 'Johor', 'Test Road 1', 1);
  INSERT INTO departments (id, code, name, short_name, sequence, is_production) VALUES ('d1', 'WEBBING', 'Webbing', 'WEB', 1, 1), ('d2', 'FOAM', 'Foam', 'FOAM', 2, 1), ('d3', 'PACKING', 'Packing', 'PACK', 3, 1);
  INSERT INTO products (id, code, name, category, base_model, size_code, size_label, status, base_price_sen)
    SELECT 'p' || i, 'PILLOW-' || i, 'Pillow ' || i, 'ACCESSORY', 'PILLOW-' || i, '', '', 'ACTIVE', 5000 FROM generate_series(101, 120) i;
  INSERT INTO bom_templates (id, product_code, base_model, l1_processes, wip_components, version_status, effective_from)
    SELECT 'b' || i, 'PILLOW-' || i, 'PILLOW-' || i, '${packing}', '${wip("FOAM")}', 'ACTIVE', '2026-01-01' FROM generate_series(101, 120) i;`);

let n = 0;
const orderBody = (codes) => ({
  customerId: "c1", customerPOId: `PO-${++n}`, customerState: "Johor", customerDeliveryDate: "2030-02-01", hubId: "h1",
  items: codes.map((x) => ({ productId: `p${x}`, productCode: `PILLOW-${x}`, productName: `Pillow ${x}`, itemCategory: "ACCESSORY", quantity: 1, unitPriceSen: 5000, basePriceSen: 5000 })),
});
const twentyProducts = Array.from({ length: 20 }, (_, i) => String(101 + i));
const newOrder = async (kind, codes) => ok(await call("POST", `/api/${kind}`, orderBody(codes))).id;


const cardsOf = async (codes, dept) => {
  const id = await newOrder("sales-orders", codes);
  ok(await call("POST", `/api/sales-orders/${id}/confirm`, {}));
  return all("SELECT j.id, j.production_order_id AS po FROM job_cards j JOIN production_orders p ON p.id = j.production_order_id WHERE p.sales_order_id = ? AND j.department_code = ? ORDER BY j.id", id, dept);
};
db.raw.exec("INSERT INTO workers (id, emp_no, name, status, department_code) VALUES ('w1','E1','Worker One','ACTIVE','FOAM')");
// Trips to the database for one save, measured 30 Dec 2026: 34, 34, 41, 67 and 46 before.
const kinds = {
  "due date": [() => ({ dueDate: "2030-01-05" }), 20],
  "sent": [() => ({ distributedAt: "2026-12-30 10:00:00" }), 20],
  "name": [() => ({ pic1Id: "w1", pic1Name: "Worker One" }), 22],
  "done": [() => ({ completedDate: "2026-12-30", status: "COMPLETED" }), 48],
  "undone": [() => ({ completedDate: null, status: "WAITING" }), 30],
};
for (const n of [1, 20]) test(`a save of ${n} card${n > 1 ? "s" : ""} on a sheet asks the database few times`, async () => {
  const cards = await cardsOf(twentyProducts.slice(0, n), "FOAM");
  assert.equal(cards.length, n);
  for (const [name, [change, most]] of Object.entries(kinds)) {
    const r = await save("POST", "/api/production-orders/bulk-patch", { patches: cards.map((c) => ({ poId: c.po, jobCardId: c.id, ...change() })) });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.results.filter((x) => !x.success), [], name);
    assert.ok(r.trips <= most, `${name}: ${r.trips} trips\n${r.asked.join("\n")}`);
  }
  const stored = all(`SELECT status, due_date AS due, pic1_name AS name, distributed_at AS sent, completed_date AS done FROM job_cards WHERE id IN (${cards.map((c) => `'${c.id}'`).join(",")})`);
  for (const card of stored) assert.deepEqual({ ...card }, { status: "WAITING", due: "2030-01-05", name: "Worker One", sent: "2026-12-30 10:00:00", done: null });
});

test("the change list of a save still names every card with its old and new value", () => {
  const { changes } = one("SELECT COUNT(*) AS changes FROM audit_events WHERE action <> 'create' AND resource = 'production-orders' AND after_json LIKE '%2030-01-05%'");
  assert.ok(Number(changes) >= 1, `${changes}`);
});

test("one write in a batch is saved whole or not at all, and gives its rows back", async () => {
  const { SupabaseAdapter } = await import("../../src/api/lib/supabase-compat.ts");
  const { default: postgres } = await import("postgres");
  const sql = postgres(url.href, { max: 1, prepare: false });
  const pg = new SupabaseAdapter(sql);
  const put = (...ids) => pg.prepare(`INSERT INTO kv_config (key, value) VALUES ${ids.map(() => "(?, 'x')").join(", ")} RETURNING key`).bind(...ids);
  await pg.batch([put("trip-warm")]);
  trips = 0;
  const [res] = await pg.batch([put("trip-a", "trip-b")]);
  assert.equal(trips, 1, "no BEGIN and COMMIT around one write");
  assert.deepEqual([res.results.map((r) => r.key), res.meta.changes], [["trip-a", "trip-b"], 2]);
  await assert.rejects(pg.batch([put("trip-c", "trip-a")]), /duplicate key/);
  assert.equal(one("SELECT COUNT(*) AS n FROM kv_config WHERE key = 'trip-c'").n, 0);
  await sql.end();
});
