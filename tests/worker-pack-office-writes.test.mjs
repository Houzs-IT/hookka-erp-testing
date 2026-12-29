// The office changes something a worker is paid or measured by; the worker's
// next opening of History shows it, also for people the change took off the card.
// Real routes, real SQL, in memory. Scans: worker-pack-scan-routes.test.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { hasSqlite } from "./_spare-wip-db.mjs";
import { all, ARM, arms, one, order, rid } from "./_work-order-db.mjs";
import { onShift, openPackDb, packApp, packVer, today } from "./_worker-pack-db.mjs";
import { Hono } from "hono";
import { writeCardMinutesChanges } from "../src/api/lib/bom-edit-card-sync.ts";
import { writeZeroMinuteFills } from "../src/api/lib/fill-zero-minutes.ts";
import { autoCloseStalePunches } from "../src/api/lib/after-punch.ts";

const PEOPLE = ["w1", "w2", "w3"];
const t = (name, fn) => test(name, { skip: !hasSqlite && "needs node:sqlite" }, async () => {
  const db = openPackDb();
  await fn(db, packApp(db));
});
async function open(call, from = today()) {
  const out = {};
  for (const w of PEOPLE) {
    const r = await call("GET", `/api/worker/history?from=${from}&to=${today()}`, undefined, { "x-worker-token": `t${w.slice(1)}` });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 800));
    out[w] = r.body.data;
  }
  return out;
}
/** Opened again after a change: what a live answer says, and what `pick` expects. */
async function openAgain(db, call, pick, want, from) {
  const got = await open(call, from);
  assert.deepEqual(PEOPLE.map((w) => pick(got[w])), want);
  db.raw.exec("DELETE FROM worker_history_snapshot");
  assert.deepEqual(got, await open(call, from), "the stored answer is the live answer");
}
const credited = (h) => h.totals.productionMinutes;
const hours = (h) => h.totals.totalMinutes / 60;
const done = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body).slice(0, 1200)); return r.body; };

/** One webbing card of an order, finished today by w1 and w2 together. */
async function finished(db) {
  const [po] = await order(db, "a", "2027-01-01", [ARM]);
  const card = arms(db, po, "WEBBING").id;
  db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED', completed_date = ?, pic1_id = 'w1', pic1_name = 'Ali', pic2_id = 'w2', pic2_name = 'Siti' WHERE id = ?").run(today(), card);
  db.raw.prepare("INSERT INTO piece_pics (job_card_id, piece_no, pic1_id, pic1_name, pic2_id, pic2_name, completed_at) VALUES (?, 1, 'w1', 'Ali', 'w2', 'Siti', ?)").run(card, new Date().toISOString());
  return { po, card };
}

t("the production page changes the second person", async (db, call) => {
  const { po, card } = await finished(db);
  assert.deepEqual(Object.values(await open(call)).map(credited), [5, 5, 0]);
  done(await call("PATCH", `/api/production-orders/${po}`, { jobCardId: card, pic2Id: "w3", pic2Name: "Third" }));
  assert.ok(packVer(db, "w2") > 0, "the one taken off the card");
  await openAgain(db, call, credited, [5, 0, 5]);
});

t("the production page un-completes a card: both lose their minutes", async (db, call) => {
  const { po, card } = await finished(db);
  await open(call);
  done(await call("PATCH", `/api/production-orders/${po}`, { jobCardId: card, status: "WAITING", completedDate: "" }));
  await openAgain(db, call, credited, [0, 0, 0]);
});

t("many cards changed at once", async (db, call) => {
  const { po, card } = await finished(db);
  await open(call);
  done(await call("POST", "/api/production-orders/bulk-patch", { patches: [{ poId: po, jobCardId: card, status: "WAITING", completedDate: "" }] }));
  await openAgain(db, call, credited, [0, 0, 0]);
});

t("a failed quality check sends the piece back", async (db, call) => {
  const { card } = await finished(db);
  db.raw.exec("INSERT INTO qc_inspections (id, stage, status, department) VALUES ('q1', 'WIP', 'PENDING', 'WEBBING')");
  db.raw.exec("INSERT INTO qc_inspection_items (id, inspection_id, item_name, severity, sequence) VALUES ('qi1', 'q1', 'Frame straight', 'MAJOR', 1)");
  await open(call);
  done(await call("POST", "/api/qc-pending/q1/complete", { subjectType: "JOB_CARD", subjectId: card, items: [{ id: "qi1", result: "FAIL", notes: "crooked", photoUrl: "data:image/jpeg;base64,AAAA" }] }));
  assert.equal(one(db, "SELECT status FROM job_cards WHERE id = ?", card).status, "BLOCKED");
  await openAgain(db, call, credited, [0, 0, 0]);
});

t("a piece taken out as damaged", async (db, call) => {
  const { card } = await finished(db);
  await open(call);
  done(await call("POST", "/adj/wip-bulk", { requestId: rid(), lines: [{ jobCardId: card, direction: "OUT", reason: "DAMAGED" }] }), 201);
  const before = await open(call);
  assert.ok(packVer(db, "w1") > 0 && packVer(db, "w2") > 0);
  db.raw.exec("DELETE FROM worker_history_snapshot");
  assert.deepEqual(before, await open(call));
});

t("a finished piece given to another order", async (db, call) => {
  const { card } = await finished(db);
  const [other] = await order(db, "z", "2027-01-01", [ARM]);
  db.raw.exec("UPDATE sales_orders SET customer_delivery_date = '2099-01-01' WHERE id = 'a'");
  db.raw.exec("UPDATE job_cards SET status = 'COMPLETED' WHERE department_code IN ('WOOD_CUT', 'FRAMING')");
  await open(call);
  done(await call("POST", "/api/order-pieces/swap", { requestId: rid(), pairs: [{ toJobCardId: arms(db, other, "WEBBING").id, fromJobCardId: card }] }));
  const orders = (h) => h.completed.map((c) => c.orderPoNo).join();
  await openAgain(db, call, orders, ["SO-z-01", "SO-z-01", ""]);
});

t("a BOM edit changes the minutes of a finished card, and a card without minutes gets them", async (db, call) => {
  const { card } = await finished(db);
  await open(call);
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("DB", db); c.set("orgId", "hookka"); c.set("userId", "u1"); await next(); });
  app.post("/edit", async (c) => c.json(await writeCardMinutesChanges(c, [{ jcId: card, deptCode: "WEBBING", fromMinutes: 10, toMinutes: 30, isCompleted: true }])));
  app.post("/fill", async (c) => c.json(await writeZeroMinuteFills(c, [{ jcId: card, poNo: "x", productCode: "x", deptCode: "WEBBING", status: "COMPLETED", minutes: 50 }])));
  assert.equal(await (await app.request("/edit", { method: "POST" })).json(), 1);
  await openAgain(db, call, credited, [15, 15, 0]);
  db.raw.prepare("UPDATE job_cards SET est_minutes = 0, production_time_minutes = 0 WHERE id = ?").run(card);
  assert.equal(await (await app.request("/fill", { method: "POST" })).json(), 1);
  await openAgain(db, call, credited, [25, 25, 0]);
});

t("a forgotten punch closed by the system overnight", async (db, call) => {
  const yesterday = new Date(Date.parse(`${today()}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  onShift(db, "w1", "WEBBING");
  db.raw.prepare("UPDATE attendance_records SET date = ?, clock_out = NULL").run(yesterday);
  await open(call, yesterday);
  assert.deepEqual(await autoCloseStalePunches(db), { scanned: 1, closed: 1 });
  await openAgain(db, call, (h) => h.attendance.map((a) => Boolean(a.clockOut)).join(), ["true", "", ""], yesterday);
});

t("the hours grid: added, changed, replaced, taken away", async (db, call) => {
  await open(call);
  const made = done(await call("POST", "/api/working-hour-entries", { workerId: "w1", date: today(), departmentCode: "WEBBING", category: "SOFA", hours: 3 }), 201);
  await openAgain(db, call, hours, [3, 0, 0]);
  done(await call("PUT", `/api/working-hour-entries/${made.data.id}`, { hours: 4 }));
  await openAgain(db, call, hours, [4, 0, 0]);
  done(await call("POST", "/api/working-hour-entries/bulk", { attendanceId: made.data.attendanceId, entries: [{ departmentCode: "WEBBING", category: "SOFA", hours: 5 }] }));
  await openAgain(db, call, hours, [5, 0, 0]);
  done(await call("POST", "/api/working-hour-entries/bulk", { attendanceId: made.data.attendanceId, entries: [] }));
  await openAgain(db, call, hours, [0, 0, 0]);
  const again = done(await call("POST", "/api/working-hour-entries", { workerId: "w1", date: today(), departmentCode: "WEBBING", category: "SOFA", hours: 2 }), 201);
  await openAgain(db, call, hours, [2, 0, 0]);
  done(await call("DELETE", `/api/working-hour-entries/${again.data.id}`));
  await openAgain(db, call, hours, [0, 0, 0]);
});

t("extra production time: approved, then removed", async (db, call) => {
  db.raw.prepare("INSERT INTO worker_nonprod_requests (id, worker_id, date, department_code, hours, status, kind) VALUES ('r1', 'w1', ?, 'WEBBING', 1, 'PENDING', 'ADD_PROD')").run(today());
  await open(call);
  done(await call("POST", "/api/working-hour-entries/nonprod-requests/r1/approve", {}));
  const extra = (h) => h.totals.addProdMinutes;
  await openAgain(db, call, extra, [60, 0, 0]);
  done(await call("POST", "/api/working-hour-entries/nonprod-requests/r1/remove", {}));
  await openAgain(db, call, extra, [0, 0, 0]);
});

t("an attendance correction, and a punch taken away", async (db, call) => {
  onShift(db, "w1", "WEBBING");
  await open(call);
  done(await call("PUT", "/api/attendance/att-w1/times", { clockIn: "07:30" }));
  const clockIns = (h) => h.attendance.map((a) => a.clockIn).join();
  await openAgain(db, call, clockIns, ["07:30", "", ""]);
  done(await call("DELETE", "/api/attendance/att-w1"));
  await openAgain(db, call, clockIns, ["", "", ""]);
});

t("the worker's own punch leaves everybody else's stored copy alone", async (db, call) => {
  await open(call);
  done(await call("POST", "/api/worker/clock", { action: "CLOCK_IN", lat: 3.1, lng: 101.6, photo: "data:image/jpeg;base64,QQ==" }, { "x-worker-token": "t1" }));
  const got = await open(call);
  assert.equal(got.w1.attendance.length, 1);
  const worked = Object.fromEntries(all(db, "SELECT cache_key, refresh_count AS n FROM worker_history_snapshot").map((r) => [r.cache_key.split(":")[1], r.n]));
  assert.deepEqual(worked, { w1: 2, w2: 1, w3: 1 });
});
