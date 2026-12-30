// What a scanned code stands for, through the real app on real Postgres: every kind of
// sticker finds its order with all its cards, pieces and the worker's day, in few round
// trips. A phone waited for eleven questions, one after the other.
import assert from "node:assert/strict";
import { connect, createServer } from "node:net";
import test, { after } from "node:test";
import { wholeApp, WORKER } from "./_app.mjs";
import { pgTestUrl } from "./_url.mjs";
import { deriveBarcodeToken } from "../../src/lib/job-card-id.ts";

// A line to the database that counts how often the app has to wait for an answer.
let trips = 0;
const real = new URL(process.env.PG_TEST_URL);
const line = createServer((app) => {
  const pg = connect(Number(real.port || 5432), real.hostname);
  let waiting = false;
  app.on("data", (d) => { if (!waiting) trips++; waiting = true; pg.write(d); });
  pg.on("data", (d) => { waiting = false; if (!app.destroyed) app.write(d); });
  for (const [a, b] of [[app, pg], [pg, app]]) { a.on("error", () => b.destroy()); a.on("close", () => b.destroy()); }
});
await new Promise((ready) => line.listen(0, "127.0.0.1", ready));
after(() => line.close());

const HYPERDRIVE = {};
const { db, call } = wholeApp({ HYPERDRIVE });
const through = new URL(real);
through.port = String(line.address().port);
HYPERDRIVE.connectionString = pgTestUrl(db.database, through.href);

const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
db.raw.exec(`
  INSERT INTO departments (id, code, name, short_name, sequence, is_production) VALUES ('d1', 'WEBBING', 'Webbing', 'WEB', 1, 1), ('d2', 'PACKING', 'Packing', 'PACK', 2, 1);
  INSERT INTO workers (id, emp_no, name, status, department_id, department_code, basic_salary_sen, join_date, working_hours_per_day, working_days_per_month) VALUES ('w1', 'E1', 'Worker One', 'ACTIVE', 'd1', 'WEBBING', 170000, '2026-01-01', 9, 26);
  INSERT INTO worker_tokens (token, worker_id) VALUES ('phone-test-token', 'w1');
  INSERT INTO attendance_records (id, employee_id, employee_name, date, clock_in, department_code, status) VALUES ('a1', 'w1', 'Worker One', '${today}', '07:55', 'WEBBING', 'PRESENT');`);
for (const [id, no] of [["po-1", "SO-1-01"], ["po-2", "SO-1-02"]]) {
  db.raw.exec(`
    INSERT INTO production_orders (id, po_no, product_code, product_name, quantity, status) VALUES ('${id}', '${no}', 'P-1', 'Bed', 1, 'IN_PROGRESS');
    INSERT INTO job_cards (id, production_order_id, department_id, department_code, department_name, sequence, status, wip_qty, wip_label) VALUES
      ('${id}-web', '${id}', 'd1', 'WEBBING', 'Webbing', 1, 'COMPLETED', 1, 'Divan'), ('${id}-pack', '${id}', 'd2', 'PACKING', 'Packing', 2, 'WAITING', 2, 'Bed');
    INSERT INTO piece_pics (job_card_id, piece_no, pic1_id, pic1_name) VALUES ('${id}-pack', 1, 'w1', 'Worker One'), ('${id}-pack', 2, NULL, NULL);`);
}
// This unit was printed while its order still had another number.
db.raw.exec(`INSERT INTO fg_units (id, unit_serial, short_code, po_id, po_no, unit_no, total_units, piece_no, total_pieces, status) VALUES ('fg-1', 'S1', 'C1', 'po-2', 'SO-OLD-02', 1, 1, 1, 1, 'PENDING')`);
const code = deriveBarcodeToken("po-1-web", "WEBBING");

const scan = async (q) => {
  trips = 0;
  const r = await call("GET", `/api/worker/scan-lookup?${new URLSearchParams(q)}`, undefined, WORKER);
  const waited = trips;
  assert.equal(r.status, 200, JSON.stringify(r).slice(0, 900));
  assert.deepEqual(r.errors.filter((e) => /\[scan-lookup\]|does not exist/.test(e)), []);
  return { ...r.body, waited };
};
const cards = (r) => r.data.map((o) => [o.id, ...o.jobCards.map((j) => j.id).sort()]);
const FIRST = [["po-1", "po-1-pack", "po-1-web"]];

test("warm up: what a new server sets up once", async () => {
  await scan({ q: "SO-1-01" });
  await scan({ q: code });
});

for (const [what, q] of [["an order number", "SO-1-01"], ["an order's id", "po-1"], ["a card's id", "po-1-web"], ["the code of a schedule line, its card finished", code], ["a number typed another way", "so-1-01"]]) {
  test(`${what} finds the order with all its cards`, async () => assert.deepEqual(cards(await scan({ q })), FIRST));
}

test("a packing sticker whose order got another number finds the order", async () => {
  assert.deepEqual(cards(await scan({ q: "SO-OLD-02" })), [["po-2", "po-2-pack", "po-2-web"]]);
});

test("one department asked: only its cards", async () => {
  assert.deepEqual(cards(await scan({ q: "SO-1-01", dept: "packing" })), [["po-1", "po-1-pack"]]);
});

test("nothing by that name: an empty answer", async () => {
  assert.deepEqual((await scan({ q: "SO-9-99" })).data, []);
  assert.deepEqual((await scan({ q: deriveBarcodeToken("no-such-card", "WEBBING") })).data, []);
});

test("the pieces and the worker's day come along", async () => {
  const r = await scan({ q: "po-1-pack" });
  const pack = r.data[0].jobCards.find((j) => j.id === "po-1-pack");
  assert.deepEqual(pack.piecePics.map((p) => [p.pieceNo, p.pic1Id]).sort(), [[1, "w1"], [2, null]]);
  assert.equal(r.currentDept, "WEBBING");
  assert.equal(r.offShift, undefined);
});

test("a schedule barcode is answered in few round trips", async () => {
  const { waited } = await scan({ q: code });

  assert.ok(waited <= 12, `${waited} round trips`);
});
