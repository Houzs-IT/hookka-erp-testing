// A job card can be scanned without a punch today and after punch-out (owner
// 2026-12-27: 「我要就算没有打卡也是可以 scan 这个 job card」). On the real routes, as
// the phone sends it: a worker token and no office session.
import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import { all, count, one, order, T1, T2 } from "./_work-order-db.mjs";
import { onShift, openPackDb, today } from "./_worker-pack-db.mjs";
import worker from "../src/api/routes/worker.ts";
import { workOrdersWorker } from "../src/api/routes/work-orders.ts";
import productionOrders from "../src/api/routes/production-orders.ts";

const BED = { code: "1003-(K)", divan: 8, gap: 12, leg: 2, size: "K", label: "6FT" };

function phone(db, headers = T1) {
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("DB", db); await next(); });
  app.route("/api/worker/work-order", workOrdersWorker);
  app.route("/api/worker", worker);
  app.route("/api/production-orders", productionOrders);
  return async (method, path, body, more = {}) => {
    const res = await app.request(
      path, { method, headers: { "Content-Type": "application/json", ...headers, ...more }, body: body && JSON.stringify(body) },
      {}, { waitUntil(p) { p?.catch?.(() => {}); }, passThroughOnException() {} },
    );
    return { status: res.status, body: await res.json() };
  };
}

/** The divan card of a department, with every other department done. */
async function divan(db, dept, home) {
  const [po] = await order(db, "o1", "2027-01-01", [BED]);
  if (home) db.raw.prepare("UPDATE workers SET department_code = ?, department_codes = NULL").run(home);
  db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED' WHERE department_code <> ?").run(dept);
  return one(db, "SELECT * FROM job_cards WHERE production_order_id = ? AND department_code = ? AND wip_type = 'DIVAN'", po, dept);
}
const cardOf = (db, card) => one(db, "SELECT * FROM job_cards WHERE id = ?", card.id);
const hours = (db) => JSON.stringify([
  all(db, "SELECT * FROM attendance_records"), all(db, "SELECT * FROM dept_scan_events"), all(db, "SELECT * FROM working_hour_entries"),
]);
const goHome = (db, id) => db.raw.prepare("UPDATE attendance_records SET clock_out = '18:05' WHERE employee_id = ?").run(id);

/** The two days nobody could scan on, and one more: a person of another department. */
const OFF = {
  "no punch today": () => {},
  "gone home, another department scanned today": (db) => { onShift(db, "w1", "FIBRE"); goHome(db, "w1"); },
  "gone home, no department scanned today": (db) => { onShift(db, "w1", "FIBRE"); db.raw.exec("DELETE FROM dept_scan_events"); goHome(db, "w1"); },
};

for (const [when, setDay] of Object.entries(OFF)) {
  test(`${when}: one scan finishes the card, in the scanner's name, and no hours move`, async () => {
    const db = openPackDb();
    const card = await divan(db, "WEBBING", "FIBRE");
    setDay(db);
    const before = hours(db);
    const call = phone(db);

    // The phone looks the sticker up first: nothing on it may say stop.
    const found = await call("GET", `/api/worker/scan-lookup?q=${card.id}`);
    assert.equal(found.status, 200);
    assert.ok(found.body.data.length > 0);
    assert.equal(found.body.currentDept, "", "a page opened before this rule stops on a department here");
    assert.equal(found.body.first, undefined);
    assert.ok(["notIn", "out"].includes(found.body.offShift));

    const done = await call("POST", `/api/production-orders/${card.production_order_id}/scan-complete`, { workerId: "w1", jobCardId: card.id });
    assert.equal(done.status, 200, JSON.stringify(done.body).slice(0, 400));
    const after = cardOf(db, card);
    assert.deepEqual([after.status, after.pic1_id, String(after.completed_date).slice(0, 10)], ["COMPLETED", "w1", today()]);
    assert.equal(hours(db), before, "a scan opens no hours and changes none");
  });

  test(`${when}: "Scan many" too`, async () => {
    const db = openPackDb();
    const card = await divan(db, "WEBBING", "FIBRE");
    setDay(db);
    const { status, body } = await phone(db)("POST", "/api/worker/work-order/complete", {
      stickers: [{ key: "k1", poId: card.production_order_id, route: "scan-complete", body: { jobCardId: card.id } }],
    });
    assert.equal(status, 200);
    assert.deepEqual([body.data[0].ok, body.data[0].code], [true, undefined], JSON.stringify(body).slice(0, 400));
    assert.equal(cardOf(db, card).status, "COMPLETED");
  });
}

test("the shared Sew / Upholstery sticker finishes the half of the person's own section", async () => {
  for (const [home, dept] of [["UPHOLSTERY", "UPHOLSTERY"], ["FAB_SEW", "FAB_SEW"], ["FAB_CUT", "FAB_SEW"]]) {
    const db = openPackDb();
    const card = await divan(db, dept, home);
    const r = await phone(db)("POST", `/api/production-orders/${card.production_order_id}/scan-complete-shared`, { workerId: "w1", wipKey: card.wip_key, pieceNo: 1 });
    assert.equal(r.status, 200, `${home}: ${JSON.stringify(r.body).slice(0, 300)}`);
    assert.equal(cardOf(db, card).status, "COMPLETED", home);
  }
});

test("on shift the department still counts: it says where the hours go", async () => {
  const db = openPackDb();
  const card = await divan(db, "WEBBING", "FIBRE");
  const call = phone(db);
  const complete = () => call("POST", `/api/production-orders/${card.production_order_id}/scan-complete`, { workerId: "w1", jobCardId: card.id });

  onShift(db, "w1", "FIBRE");
  const wrong = await complete();
  assert.deepEqual([wrong.status, wrong.body.code, wrong.body.currentDept, wrong.body.cardDept], [409, "WRONG_DEPT", "FIBRE", "WEBBING"]);
  assert.equal((await call("GET", "/api/worker/current-dept")).body.data.currentDept, "FIBRE");

  db.raw.exec("DELETE FROM dept_scan_events; UPDATE workers SET department_code = NULL; UPDATE attendance_records SET department_code = ''");
  const first = await complete();
  assert.deepEqual([first.status, first.body.code], [409, "DEPT_SCAN_FIRST"], "no QR, and no department on their record");
  const day = async (more) => (await call("GET", "/api/worker/current-dept", undefined, more)).body.data;
  assert.equal((await day()).first, "DEPT_SCAN_FIRST");
  assert.equal((await day({ cookie: "hookka_session=x" })).first, undefined, "an office browser completes as the office");
  assert.equal(cardOf(db, card).status, "WAITING");

  goHome(db, "w1");
  assert.equal((await complete()).status, 200, "after punch-out it goes");
});

test("a punch puts a worker in their own department: no department QR needed (owner 2026-12-27)", async () => {
  const db = openPackDb();
  const card = await divan(db, "WEBBING", "WEBBING");
  const call = phone(db);
  onShift(db, "w1", "WEBBING");
  db.raw.exec("DELETE FROM dept_scan_events");
  const day = (await call("GET", "/api/worker/current-dept")).body.data;
  assert.deepEqual([day.first, day.currentDept], [undefined, "WEBBING"], "the phone holds nothing back");
  const before = hours(db);
  const done = await call("POST", `/api/production-orders/${card.production_order_id}/scan-complete`, { workerId: "w1", jobCardId: card.id });
  assert.equal(done.status, 200, JSON.stringify(done.body).slice(0, 400));
  assert.deepEqual([cardOf(db, card).status, cardOf(db, card).pic1_id], ["COMPLETED", "w1"]);
  assert.equal(hours(db), before);
  assert.equal(count(db, "dept_scan_events"), 0, "the hours of the day already start in their own department");
  // The card of another department still asks for that department's QR.
  const other = db.raw.prepare("SELECT * FROM job_cards WHERE department_code = 'FRAMING' AND status = 'WAITING' LIMIT 1").get();
  if (other) {
    const r = await call("POST", `/api/production-orders/${other.production_order_id}/scan-complete`, { workerId: "w1", jobCardId: other.id });
    assert.deepEqual([r.status, r.body.code, r.body.currentDept], [409, "WRONG_DEPT", "WEBBING"]);
  }
});

// Owner 2026-12-27: "nobody who is in Warehouse for the hours scans his WIP there".
test("on shift the shared Sew / Upholstery sticker needs its department too", async () => {
  const shared = async (home, here, dept) => {
    const db = openPackDb();
    const card = await divan(db, dept, home);
    onShift(db, "w1", here);
    const call = phone(db);
    const before = hours(db);
    const post = { workerId: "w1", wipKey: card.wip_key, pieceNo: 1 };
    const one = await call("POST", `/api/production-orders/${card.production_order_id}/scan-complete-shared`, post);
    const after = cardOf(db, card);
    // "Scan many" answers the same for the same sticker.
    const many = await call("POST", "/api/worker/work-order/complete", {
      stickers: [{ key: "k1", poId: card.production_order_id, route: "scan-complete-shared", body: { wipKey: card.wip_key, pieceNo: 1 } }],
    });
    const day = (await call("GET", "/api/worker/current-dept")).body.data;
    assert.equal(hours(db), before);
    return { one, after, many: many.body.data[0], half: day.sharedDept };
  };
  // In Warehouse, Framing or R&D nobody finishes a card of the two sections.
  for (const [home, here, half] of [
    ["UPHOLSTERY", "WAREHOUSING", "UPHOLSTERY"], ["FRAMING", "FRAMING", "UPHOLSTERY"], ["UPHOLSTERY", "R_AND_D", "UPHOLSTERY"],
    ["FAB_SEW", "WAREHOUSING", "FAB_SEW"], ["FAB_CUT", "PACKING", "FAB_SEW"],
  ]) {
    const r = await shared(home, here, half);
    assert.deepEqual([r.one.status, r.one.body.code, r.one.body.currentDept, r.one.body.cardDept], [409, "WRONG_DEPT", here, half], `${home} in ${here}`);
    assert.deepEqual([r.after.status, r.after.pic1_id], ["WAITING", null], `${home} in ${here}`);
    assert.deepEqual([r.many.ok, r.many.code], [false, "WRONG_DEPT"], `${home} in ${here}`);
    assert.equal(r.half, half);
  }
  // Where they are is what they finish: their own section, or the one whose QR they scanned.
  for (const [home, here, half] of [
    ["UPHOLSTERY", "UPHOLSTERY", "UPHOLSTERY"], ["FAB_SEW", "FAB_SEW", "FAB_SEW"], ["FAB_CUT", "FAB_CUT", "FAB_SEW"],
    ["FRAMING", "UPHOLSTERY", "UPHOLSTERY"], ["FAB_SEW", "UPHOLSTERY", "UPHOLSTERY"], ["UPHOLSTERY", "FAB_SEW", "FAB_SEW"],
  ]) {
    const r = await shared(home, here, half);
    assert.equal(r.one.status, 200, `${home} in ${here}: ${JSON.stringify(r.one.body).slice(0, 300)}`);
    assert.deepEqual([r.after.status, r.after.pic1_id], ["COMPLETED", "w1"], `${home} in ${here}`);
    assert.equal(r.half, half, "the phone shows the same half");
  }
});

test("off shift their own department comes first when a number has several cards", async () => {
  const db = openPackDb();
  db.raw.exec("UPDATE workers SET department_code = 'FOAM'");
  const day = async (h) => (await phone(db, h)("GET", "/api/worker/current-dept")).body.data;
  assert.deepEqual(await day(T1), { sharedDept: "UPHOLSTERY", offShift: "notIn", currentDept: "", depts: ["FOAM"] });
  onShift(db, "w2", "WEBBING");
  assert.deepEqual(await day(T2), { sharedDept: "UPHOLSTERY", currentDept: "WEBBING" });
  goHome(db, "w2");
  assert.deepEqual(await day(T2), { sharedDept: "UPHOLSTERY", offShift: "out", currentDept: "", depts: ["WEBBING"] });
});

test("a department QR still needs an open day, because it counts hours", async () => {
  const db = openPackDb();
  const scan = () => phone(db)("POST", "/api/worker/dept-scan", { departmentCode: "WEBBING", category: "SOFA" });
  const early = await scan();
  assert.deepEqual([early.status, early.body.error], [400, "PUNCH_IN_FIRST"]);
  onShift(db, "w1", "FIBRE");
  assert.equal((await scan()).status, 200);
  const n = count(db, "dept_scan_events");
  goHome(db, "w1");
  const late = await scan();
  assert.deepEqual([late.status, late.body.error], [400, "PUNCHED_OUT"]);
  assert.equal(count(db, "dept_scan_events"), n, "nothing was written");
});

// Seen in a load test (28 Dec 2026): the database refused one question, and a person
// without a punch was told they are at work in their own department. The phone then
// stops them on every other card and keeps that answer until the page is opened again.
test("a database that refuses is not a department", async () => {
  const db = openPackDb();
  const card = await divan(db, "WEBBING", "FIBRE");
  let refused = /attendance_records|dept_scan_events/i;
  const lost = async () => { throw Object.assign(new Error("write CONNECTION_CLOSED"), { code: "CONNECTION_CLOSED" }); };
  // The refusal comes with the answer, as from the real adapter, never while asking.
  const turned = new WeakSet();
  const no = () => { const s = { bind: no, all: lost, first: lost, run: lost }; turned.add(s); return s; };
  // Questions sent together are refused together.
  const batch = (list) => (list.some((s) => turned.has(s)) ? lost() : db.batch(list));
  const busy = new Proxy(db, { get: (o, k) => (k === "prepare" ? (sql) => (refused.test(sql) ? no() : o.prepare(sql)) : k === "batch" ? batch : typeof o[k] === "function" ? o[k].bind(o) : o[k]) });
  const call = phone(busy);

  const found = await call("GET", `/api/worker/scan-lookup?q=${card.id}`);
  assert.ok(found.body.data.length > 0, "the card itself was found");
  const told = (await call("GET", "/api/worker/current-dept")).body.data;
  for (const day of [found.body, told]) {
    assert.equal(day.currentDept, undefined, "not known, so nothing is held back; Complete decides");
    assert.equal(day.offShift, undefined);
    assert.equal(day.unknown, undefined, "a word for the server only");
  }

  refused = /FROM departments/i;
  const app = new Hono();
  let error;
  app.use("*", async (c, next) => { c.set("DB", busy); await next(); });
  app.route("/api/worker", worker);
  app.onError((e, c) => { error = e; return c.json({}, 503); });
  assert.equal((await app.request("/api/worker/dept-completed", { headers: T1 }, {})).status, 503, "worker.ts answers \"try again\", and the phone does");
  assert.equal(error.code, "CONNECTION_CLOSED");
});
