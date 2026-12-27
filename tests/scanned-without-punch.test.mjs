// The Attendance reminder "scanned a job card, but did not clock in" (owner
// 2026-12-27): GET /api/attendance/scanned-without-punch.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Hono } from "hono";
import { all, one, order, T1 } from "./_work-order-db.mjs";
import { openPackDb, packApp } from "./_worker-pack-db.mjs";
import attendance from "../src/api/routes/attendance.ts";
import productionOrders from "../src/api/routes/production-orders.ts";
import { classifyPath } from "../src/api/lib/mcp-access.ts";
import { noPunchDetail, noPunchHeadline, noPunchPeople } from "../src/lib/scanned-without-punch.ts";

// Fixed days, so nothing depends on when the test runs.
const DAY = "2026-03-04"; // a Wednesday
const SUNDAY = "2026-03-08";
/** A moment of DAY as the scans store it: Malaysia time written as UTC. */
const at = (hhmm, date = DAY) => new Date(Date.parse(`${date}T${hhmm}:00+08:00`)).toISOString();

let n = 0;
/** One piece of a card, as the scan writes it: pic1 keeps completed_at, a second person moves last_scan_at. */
function piece(db, { card = `jc-${n}`, pic1 = null, one: first = null, pic2 = null, two = null } = {}) {
  n += 1;
  db.raw.prepare("INSERT INTO piece_pics (job_card_id, piece_no, pic1_id, pic2_id, completed_at, last_scan_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(card, n, pic1, pic2, first, two ?? first);
}
const list = async (db, date = DAY) => {
  const r = await packApp(db)("GET", `/api/attendance/scanned-without-punch?date=${date}`);
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 600));
  return r.body.data;
};
const ids = async (db, date) => (await list(db, date)).map((p) => p.employeeId).sort();
const punch = (db, worker, clockIn, date = DAY) =>
  db.raw.prepare("INSERT INTO attendance_records (id, employee_id, date, clock_in) VALUES (?, ?, ?, ?)").run(`att-${worker}-${date}`, worker, date, clockIn);

test("one row a person: cards counted once, first and last scan in Malaysia time", async () => {
  const db = openPackDb();
  piece(db, { card: "jc-a", pic1: "w1", one: at("07:12") });
  piece(db, { card: "jc-a", pic1: "w1", one: at("07:12") });
  piece(db, { card: "jc-b", pic1: "w1", one: at("19:40") });
  const [p, ...rest] = await list(db);
  assert.equal(rest.length, 0);
  assert.deepEqual(p, { employeeId: "w1", empNo: "E1", name: "Ali", department: "Webbing", cards: 2, firstScan: "07:12", lastScan: "19:40" });
});

test("the second person of a piece counts at their own moment, the first at theirs", async () => {
  const db = openPackDb();
  // The first person signed yesterday; the second one today.
  piece(db, { pic1: "w1", one: at("17:00", "2026-03-03"), pic2: "w2", two: at("08:30") });
  assert.deepEqual((await list(db)).map((p) => [p.employeeId, p.firstScan]), [["w2", "08:30"]]);
  assert.deepEqual(await ids(db, "2026-03-03"), ["w1"]);
});

test("the day is the Malaysia day: midnight to midnight", async () => {
  const db = openPackDb();
  piece(db, { pic1: "w1", one: at("00:00") }); // 16:00 UTC of the day before
  piece(db, { pic1: "w2", one: at("23:59") });
  assert.deepEqual(await ids(db), ["w1", "w2"]);
  assert.deepEqual(await ids(db, "2026-03-03"), []);
  assert.deepEqual(await ids(db, "2026-03-05"), []);
});

test("a clock-in that day takes the person off; a row without one does not", async () => {
  const db = openPackDb();
  for (const w of ["w1", "w2", "w3"]) piece(db, { pic1: w, one: at("07:00") });
  punch(db, "w1", "08:00");
  punch(db, "w2", "");
  punch(db, "w3", "08:00", "2026-03-05"); // the next morning's punch is another day's
  assert.deepEqual(await ids(db), ["w2", "w3"]);
});

test("left out: names the office entered", async () => {
  const db = openPackDb();
  // A completion typed in the office carries the bare date.
  piece(db, { pic1: "w1", one: DAY, pic2: "w2", two: DAY });
  // A moment, but an office user put the name there (office scanner, sheet edit).
  piece(db, { card: "jc-office", pic1: "w3", one: at("10:00") });
  db.raw.prepare("INSERT INTO job_card_events (id, job_card_id, event_type, payload, actor_user_id, source, ts) VALUES ('e1', 'jc-office', 'PIC_ASSIGNED', ?, 'u1', 'scan', ?)")
    .run(JSON.stringify({ slot: "pic1", to: "w3" }), at("10:00"));
  assert.deepEqual(await ids(db), []);
});

test("left out: outsource, test accounts, people who left, approved leave", async () => {
  const db = openPackDb();
  const add = db.raw.prepare("INSERT INTO workers (id, emp_no, name, is_outsource, status) VALUES (?, ?, ?, ?, ?)");
  add.run("o1", "E91", "Flagged", 1, "ACTIVE");
  add.run("o2", "OSC-1", "By number", 0, "ACTIVE");
  add.run("o3", "E93", "OUTSOURCE Team", 0, "ACTIVE");
  add.run("t1x", "TEST1", "Trial", 0, "ACTIVE");
  add.run("g1", "E95", "Left", 0, "RESIGNED");
  for (const w of ["o1", "o2", "o3", "t1x", "g1", "w1", "w2"]) piece(db, { pic1: w, one: at("07:00") });
  const leave = db.raw.prepare("INSERT INTO leaves (id, worker_id, status, start_date, end_date) VALUES (?, ?, ?, ?, ?)");
  leave.run("l1", "w1", "APPROVED", "2026-03-03", "2026-03-04");
  leave.run("l2", "w2", "PENDING", DAY, DAY);
  assert.deepEqual(await ids(db), ["w2"], "only a leave that was approved takes a person off");
});

test("left out: Sundays and public holidays", async () => {
  const db = openPackDb();
  piece(db, { pic1: "w1", one: at("09:00", SUNDAY) });
  piece(db, { pic1: "w2", one: at("09:00") });
  assert.deepEqual(await ids(db, SUNDAY), []);
  assert.deepEqual(await ids(db), ["w2"]);
  db.raw.prepare("INSERT INTO kv_config (key, value) VALUES ('public_holidays', ?)").run(JSON.stringify([DAY]));
  assert.deepEqual(await ids(db), []);
});

const app = (db, role) => {
  const a = new Hono();
  a.use("*", async (c, next) => {
    c.set("DB", db);
    if (role) { c.set("orgId", "hookka"); c.set("userId", "u1"); c.set("userRole", role); }
    await next();
  });
  a.route("/api/attendance", attendance);
  a.route("/api/production-orders", productionOrders);
  return async (method, path, body, headers = {}) => {
    const res = await a.request(path, { method, headers: { "Content-Type": "application/json", ...headers }, body: body && JSON.stringify(body) }, {}, { waitUntil(p) { p?.catch?.(() => {}); }, passThroughOnException() {} });
    return { status: res.status, body: await res.json() };
  };
};

test("what the two real scanners write: the phone's scan counts, the office scanner's does not", async () => {
  for (const [who, role, headers, expected] of [["phone", null, T1, ["w1"]], ["office", "SUPER_ADMIN", {}, []]]) {
    const db = openPackDb();
    const [po] = await order(db, "o1", "2027-01-01", [{ code: "1003-(K)", divan: 8, gap: 12, leg: 2, size: "K", label: "6FT" }]);
    db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED' WHERE department_code <> 'WEBBING'").run();
    const card = one(db, "SELECT * FROM job_cards WHERE production_order_id = ? AND department_code = 'WEBBING' AND wip_type = 'DIVAN'", po);
    const done = await app(db, role)("POST", `/api/production-orders/${po}/scan-complete`, { workerId: "w1", jobCardId: card.id }, headers);
    assert.equal(done.status, 200, `${who}: ${JSON.stringify(done.body).slice(0, 400)}`);
    const [stamp] = all(db, "SELECT completed_at FROM piece_pics WHERE pic1_id = 'w1'");
    assert.match(stamp.completed_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    db.raw.prepare("UPDATE piece_pics SET completed_at = ?, last_scan_at = ?").run(at("07:00"), at("07:00"));
    assert.deepEqual(await ids(db), expected, who);
  }
});

test("whoever may not read attendance gets nothing; a wrong date is refused", async () => {
  const db = openPackDb();
  assert.equal((await app(db, "USER")("GET", `/api/attendance/scanned-without-punch?date=${DAY}`)).status, 403);
  assert.equal((await app(db, "SUPER_ADMIN")("GET", "/api/attendance/scanned-without-punch?date=yesterday")).status, 400);
});

test("the AI connector can read it under the attendance permission", () => {
  const d = classifyPath("/api/attendance/scanned-without-punch");
  assert.deepEqual([d.ok, d.resources], [true, ["attendance"]]);
});

test("the words of the notice; no reply means nobody", () => {
  assert.equal(noPunchHeadline(1), "1 person scanned job cards on this day but did not clock in");
  assert.equal(noPunchHeadline(3), "3 people scanned job cards on this day but did not clock in");
  const p = { employeeId: "w1", empNo: "E1", name: "Ali", department: "Webbing", cards: 1, firstScan: "07:12", lastScan: "07:12" };
  assert.equal(noPunchDetail(p), "E1 · Webbing · 1 card · scanned 07:12");
  assert.equal(noPunchDetail({ ...p, cards: 2, lastScan: "19:40" }), "E1 · Webbing · 2 cards · scanned 07:12 to 19:40");
  for (const reply of [null, undefined, { success: false }, { data: null }]) assert.deepEqual(noPunchPeople(reply), []);
});

test("a click on a name opens Working Hours on exactly that day, also one of last month, and keeps typed rows", () => {
  const src = readFileSync(new URL("../src/pages/employees.tsx", import.meta.url), "utf8");
  // The kept range is dropped when it is not of this month, so the picked day must not go through it.
  for (const end of ["from", "to"]) {
    assert.ok(src.includes(`openFor?.date ?? readPersistedDateRangeThisMonth("employees:working-hours:dateRange").${end}`), end);
  }
  assert.match(src, /if \(tab\.key !== activeTab\) setOpenHoursFor\(undefined\)/);
});
