// Removing an approved non-production request gives back the hours the approval
// took, not the hours that were asked (owner 2026-12-27). Real routes, real SQL.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { hasSqlite } from "./_spare-wip-db.mjs";
import { all, one } from "./_work-order-db.mjs";
import { openPackDb, packApp, today } from "./_worker-pack-db.mjs";
import { autofillWorkingHoursFromPunch } from "../src/api/lib/punch-autofill.ts";

const BASE = "/api/working-hour-entries";
const APPROVED_NOTE = "Non-production (approved)";

const t = (name, fn) => test(name, { skip: !hasSqlite && "needs node:sqlite" }, async () => {
  const db = openPackDb();
  if (!db.raw.prepare("SELECT 1 FROM pragma_table_info('worker_nonprod_requests') WHERE name = ?").get("taken_from")) {
    db.raw.exec("ALTER TABLE worker_nonprod_requests ADD COLUMN taken_from TEXT");
  }
  for (const [code, production] of [["WEBBING", 1], ["FRAMING", 1], ["REPAIR", 0]]) {
    if (!one(db, "SELECT code FROM departments WHERE code = ?", code)) {
      db.raw.prepare("INSERT INTO departments (id, code, name) VALUES (?, ?, ?)").run(`d-${code}`, code, code);
    }
    db.raw.prepare("UPDATE departments SET is_production = ? WHERE code = ?").run(production, code);
  }
  await fn(db, packApp(db));
});

const done = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body).slice(0, 1200)); return r.body; };
async function entry(call, departmentCode, hours) {
  const category = departmentCode === "REPAIR" ? "" : "SOFA";
  return done(await call("POST", BASE, { workerId: "w1", date: today(), departmentCode, category, hours }), 201).data.id;
}
function ask(db, id, hours, extra = {}) {
  db.raw.prepare("INSERT INTO worker_nonprod_requests (id, worker_id, date, department_code, hours, status, kind) VALUES (?, 'w1', ?, 'REPAIR', ?, 'PENDING', 'NONPROD')")
    .run(id, today(), hours);
  for (const [col, v] of Object.entries(extra)) db.raw.prepare(`UPDATE worker_nonprod_requests SET ${col} = ? WHERE id = ?`).run(v, id);
}
const approve = (call, id, approvedHours) => call("POST", `${BASE}/nonprod-requests/${id}/approve`, { approvedHours });
const remove = (call, id) => call("POST", `${BASE}/nonprod-requests/${id}/remove`, {});
const status = (db, id) => one(db, "SELECT status FROM worker_nonprod_requests WHERE id = ?", id).status;
const rows = (db) => all(db, "SELECT id, department_code, hours, notes FROM working_hour_entries WHERE worker_id = 'w1' AND date = ?", today());
const round = (n) => Math.round(Number(n) * 100) / 100;
const hoursOf = (db, id) => round(rows(db).find((r) => r.id === id)?.hours ?? 0);
const total = (db) => round(rows(db).reduce((s, r) => s + Number(r.hours), 0));
const byDept = (db) => rows(db).map((r) => `${r.department_code} ${round(r.hours)}`).sort();

t("asked 2 hours, approved 1: Remove gives back 1", async (db, call) => {
  const web = await entry(call, "WEBBING", 8);
  ask(db, "r1", 2);
  done(await approve(call, "r1", 1));
  assert.equal(hoursOf(db, web), 7);
  assert.equal(total(db), 8);
  done(await remove(call, "r1"));
  assert.equal(hoursOf(db, web), 8);
  assert.equal(total(db), 8);
  assert.equal(status(db, "r1"), "REMOVED");
});

t("hours taken from two entries go back to the same two", async (db, call) => {
  const web = await entry(call, "WEBBING", 1.5);
  const frame = await entry(call, "FRAMING", 1);
  ask(db, "r1", 3);
  done(await approve(call, "r1", 2));
  assert.deepEqual([hoursOf(db, web), hoursOf(db, frame), total(db)], [0, 0.5, 2.5]);
  done(await remove(call, "r1"));
  assert.deepEqual([hoursOf(db, web), hoursOf(db, frame), total(db)], [1.5, 1, 2.5]);
});

t("fewer production hours than approved: only what was taken comes back", async (db, call) => {
  const web = await entry(call, "WEBBING", 0.5);
  ask(db, "r1", 2);
  done(await approve(call, "r1", 1.5));
  done(await remove(call, "r1"));
  assert.equal(hoursOf(db, web), 0.5);
  assert.equal(total(db), 0.5);
});

t("an entry deleted in between: its hours go to the largest production entry", async (db, call) => {
  const web = await entry(call, "WEBBING", 1.5);
  const frame = await entry(call, "FRAMING", 1);
  ask(db, "r1", 2);
  done(await approve(call, "r1", 2));
  done(await call("DELETE", `${BASE}/${web}`));
  const before = total(db);
  done(await remove(call, "r1"));
  assert.equal(hoursOf(db, frame), 2.5);
  assert.equal(total(db), before);
});

t("the office lowered or deleted the approved row: no more than it holds comes back", async (db, call) => {
  const web = await entry(call, "WEBBING", 8);
  ask(db, "r1", 2);
  ask(db, "r2", 2);
  const first = done(await approve(call, "r1", 1)).data.entryId;
  const second = done(await approve(call, "r2", 1)).data.entryId;
  done(await call("PUT", `${BASE}/${first}`, { hours: 0.25 }));
  done(await call("DELETE", `${BASE}/${second}`));
  const before = total(db);
  done(await remove(call, "r1"));
  done(await remove(call, "r2"));
  assert.equal(total(db), before);
  assert.equal(hoursOf(db, web), 6.25);
});

t("the day saved again under new ids: the approved row is still found", async (db, call) => {
  await entry(call, "WEBBING", 8);
  ask(db, "r1", 1);
  done(await approve(call, "r1", 1));
  db.raw.exec("UPDATE working_hour_entries SET id = id || '-again'");
  done(await remove(call, "r1"));
  assert.deepEqual(byDept(db), ["WEBBING 8"]);
});

t("approved before there was a record: the approved hours, never more than the row holds", async (db, call) => {
  const web = await entry(call, "WEBBING", 7);
  const row = await entry(call, "REPAIR", 1);
  db.raw.prepare("UPDATE working_hour_entries SET notes = ? WHERE id = ?").run(APPROVED_NOTE, row);
  ask(db, "r1", 2, { status: "APPROVED", approved_hours: 1, entry_id: row });
  done(await remove(call, "r1"));
  assert.equal(hoursOf(db, web), 8);
  assert.equal(total(db), 8);

  const lowered = await entry(call, "REPAIR", 0.5);
  ask(db, "r2", 2, { status: "APPROVED", approved_hours: 1, entry_id: lowered });
  done(await remove(call, "r2"));
  assert.equal(hoursOf(db, web), 8.5);
});

t("approved before punch-out: the punch-out split took the hours, Remove gives them back", async (db, call) => {
  ask(db, "r1", 2);
  done(await approve(call, "r1", 1));
  const att = one(db, "SELECT id FROM attendance_records WHERE employee_id = 'w1' AND date = ?", today()).id;
  await autofillWorkingHoursFromPunch(db, { attendanceId: att, workerId: "w1", date: today(), clockIn: "08:00", clockOut: "18:00", homeDeptCode: "WEBBING" });
  const day = total(db);
  assert.ok(day > 1, "the punch-out wrote its rows");
  done(await remove(call, "r1"));
  assert.deepEqual(byDept(db), [`WEBBING ${day}`]);
});

for (const [how, change] of [
  ["wrote its own note on the punch-out row", async (call, row) => done(await call("PUT", `${BASE}/${row.id}`, { category: "SOFA", notes: "checked" }))],
  ["deleted the punch-out row and keyed the day itself", async (call, row) => {
    done(await call("DELETE", `${BASE}/${row.id}`));
    await entry(call, "WEBBING", Number(row.hours));
  }],
]) {
  t(`approved before punch-out, then the office ${how}: the day keeps its hours`, async (db, call) => {
    ask(db, "r1", 2);
    done(await approve(call, "r1", 1));
    const att = one(db, "SELECT id FROM attendance_records WHERE employee_id = 'w1' AND date = ?", today()).id;
    await autofillWorkingHoursFromPunch(db, { attendanceId: att, workerId: "w1", date: today(), clockIn: "08:00", clockOut: "18:00", homeDeptCode: "WEBBING" });
    await change(call, rows(db).find((r) => r.department_code === "WEBBING"));
    const day = total(db);
    done(await remove(call, "r1"));
    assert.deepEqual(byDept(db), [`WEBBING ${day}`]);
  });
}

t("approved before punch-out and removed before it too: nothing was taken", async (db, call) => {
  ask(db, "r1", 2);
  done(await approve(call, "r1", 1));
  done(await remove(call, "r1"));
  assert.deepEqual(rows(db), []);
});

t("a punch-out split that was there first and had no production hours gets nothing added", async (db, call) => {
  const auto = await entry(call, "REPAIR", 8);
  db.raw.prepare("UPDATE working_hour_entries SET notes = 'Auto from punch' WHERE id = ?").run(auto);
  ask(db, "r1", 1);
  done(await approve(call, "r1", 1));
  done(await remove(call, "r1"));
  assert.deepEqual(byDept(db), ["REPAIR 8"]);
});

t("two clicks on Approve write the hours once", async (db, call) => {
  const web = await entry(call, "WEBBING", 8);
  ask(db, "r1", 1);
  let second;
  db.beforeBatch = async () => { second = await approve(call, "r1", 1); };
  const first = await approve(call, "r1", 1);
  assert.deepEqual([second.status, first.status], [200, 409]);
  assert.equal(first.body.error, "Request already APPROVED");
  assert.equal(hoursOf(db, web), 7);
  assert.equal(total(db), 8);
  assert.equal(rows(db).length, 2);
});

t("two clicks on Remove give the hours back once", async (db, call) => {
  const web = await entry(call, "WEBBING", 8);
  ask(db, "r1", 1);
  done(await approve(call, "r1", 1));
  let second;
  db.beforeBatch = async () => { second = await remove(call, "r1"); };
  const first = await remove(call, "r1");
  assert.deepEqual([second.status, first.status], [200, 409]);
  assert.equal(hoursOf(db, web), 8);
  assert.equal(total(db), 8);
  assert.equal(status(db, "r1"), "REMOVED");
});

t("Approve and Remove pressed together from two places", async (db, call) => {
  const web = await entry(call, "WEBBING", 8);
  ask(db, "r1", 1);
  const approved = await Promise.all([approve(call, "r1", 1), approve(call, "r1", 1)]);
  assert.deepEqual(approved.map((r) => r.status).sort(), [200, 409]);
  assert.deepEqual([hoursOf(db, web), total(db)], [7, 8]);
  const removed = await Promise.all([remove(call, "r1"), remove(call, "r1")]);
  assert.deepEqual(removed.map((r) => r.status).sort(), [200, 409]);
  assert.deepEqual([hoursOf(db, web), total(db)], [8, 8]);
});

test("Employee Performance counts the approved extra time, not the asked", () => {
  const page = readFileSync(new URL("../src/pages/employees.tsx", import.meta.url), "utf8");
  const sum = page.slice(page.indexOf("const addProdMins = useMemo"), page.indexOf("}, [addProdResp"));
  assert.match(sum, /r\.approvedHours \?\? r\.hours/);
});

t("a Reject that read the request before it was approved leaves it approved", async (db, call) => {
  await entry(call, "WEBBING", 8);
  ask(db, "r1", 1);
  const reject = (body) => call("POST", `${BASE}/nonprod-requests/r1/reject`, body);
  db.readCache = new Map();
  done(await reject({}), 400); // the PENDING row is now in the cache
  done(await approve(call, "r1", 1));
  done(await reject({ reason: "too late" }), 409);
  assert.equal(status(db, "r1"), "APPROVED");
});
