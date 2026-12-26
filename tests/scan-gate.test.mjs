// Worker phone: a card completes only after punch-in + a department QR scan
// today, for that department; outsource exempt (owner 2026-11-17). After
// punch-out the cards of the day's departments still complete (owner
// 2026-12-26: 「放工后scan 不可以？」).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decideScanGate, checkWorkerScanGate, loadWorkersAtDept, phoneScanDay } from "../src/api/lib/scan-gate.ts";

const base = { isOutsource: false, clockIn: "08:01", clockOut: null, deptScans: ["FAB_SEW"], cardDept: "FAB_SEW" };

test("punched in + scanned this department → allowed", () => {
  assert.equal(decideScanGate(base), null);
  assert.equal(decideScanGate({ ...base, cardDept: "fab_sew " }), null);
  assert.equal(decideScanGate({ ...base, cardDept: null }), null); // section sticker: any dept scan
  assert.equal(decideScanGate({ ...base, cardDept: null, sharedDept: "UPHOLSTERY" }), null); // also for the other half
});

test("not punched in → PUNCH_IN_FIRST", () => {
  assert.equal(decideScanGate({ ...base, clockIn: null }).code, "PUNCH_IN_FIRST");
  assert.equal(decideScanGate({ ...base, clockIn: "" }).code, "PUNCH_IN_FIRST");
  assert.equal(decideScanGate({ ...base, clockIn: null, clockOut: "20:00" }).code, "PUNCH_IN_FIRST");
});

test("punched out: every department scanned today still completes, no other", () => {
  const out = { ...base, clockOut: "20:00", deptScans: ["WEBBING", "UPHOLSTERY", "WEBBING"] };
  for (const cardDept of ["UPHOLSTERY", "webbing "]) assert.equal(decideScanGate({ ...out, cardDept }), null, cardDept);
  // The shared Sew / Upholstery sticker: what it would complete must be one of them.
  assert.equal(decideScanGate({ ...out, cardDept: null, sharedDept: "UPHOLSTERY" }), null);
  assert.equal(decideScanGate({ ...out, cardDept: null, sharedDept: "FAB_SEW" }).code, "PUNCHED_OUT");
  const other = decideScanGate({ ...out, cardDept: "FOAM" });
  assert.equal(other.code, "PUNCHED_OUT");
  assert.deepEqual(other.okDepts, ["WEBBING", "UPHOLSTERY"]);
  assert.match(other.error, /still complete cards of Webbing, Upholstery/);
  const none = decideScanGate({ ...out, deptScans: [] });
  assert.deepEqual([none.code, none.okDepts], ["PUNCHED_OUT", []]);
  assert.equal(decideScanGate({ ...out, deptScans: [], cardDept: null }).code, "PUNCHED_OUT");
});

test("punched in but no department QR today → DEPT_SCAN_FIRST", () => {
  assert.equal(decideScanGate({ ...base, deptScans: [] }).code, "DEPT_SCAN_FIRST");
});

test("card of another department than the last scan → WRONG_DEPT, in department names", () => {
  const r = decideScanGate({ ...base, deptScans: ["FAB_SEW", "FAB_CUT"] });
  assert.equal(r.code, "WRONG_DEPT");
  assert.deepEqual([r.currentDept, r.cardDept], ["FAB_CUT", "FAB_SEW"]); // the phone says it in its own language
  assert.match(r.error, /belongs to Fabric Sewing, but your last department scan is Fabric Cutting/);
});

test("outsource skips every check", () => {
  assert.equal(decideScanGate({ ...base, isOutsource: true, clockIn: null, deptScans: [], cardDept: "X" }), null);
});

// A tiny fake DB keyed by the table the SQL reads.
const fakeDb = (rows) => ({
  prepare: (sql) => ({
    bind: () => ({
      first: async () => {
        if (/FROM workers/.test(sql)) return rows.worker ?? null;
        if (/FROM attendance_records/.test(sql)) return rows.att ?? null;
        return null;
      },
      all: async () => {
        if (/FROM dept_scan_events/.test(sql)) { if (rows.scanThrows) throw new Error("no table"); return { results: rows.scans ?? [] }; }
        if (/FROM workers/.test(sql)) return { results: rows.people ?? [] };
        if (/FROM attendance_records/.test(sql)) return { results: rows.punches ?? [] };
        return { results: [] };
      },
    }),
  }),
});

test("loader: outsource by OSC number / OUTSOURCE name / flag, and today's punch + scan", async () => {
  for (const worker of [{ empNo: "OSC12", name: "A" }, { empNo: "HK1", name: "Outsource B" }, { empNo: "HK2", name: "C", isOutsource: true }]) {
    assert.equal(await checkWorkerScanGate(fakeDb({ worker }), "w", "FAB_SEW"), null);
  }
  const staff = { empNo: "HK3", name: "D", isOutsource: false };
  assert.equal((await checkWorkerScanGate(fakeDb({ worker: staff }), "w", "FAB_SEW")).code, "PUNCH_IN_FIRST");
  assert.equal((await checkWorkerScanGate(fakeDb({ worker: staff, att: { clockIn: "08:00" }, scanThrows: true }), "w", "FAB_SEW")).code, "DEPT_SCAN_FIRST");
  assert.equal(await checkWorkerScanGate(fakeDb({ worker: staff, att: { clockIn: "08:00" }, scans: [{ departmentcode: "FAB_SEW" }] }), "w", "FAB_SEW"), null);
  const gone = { worker: staff, att: { clock_in: "08:00", clock_out: "20:00" }, scans: [{ departmentcode: "FOAM" }, { departmentcode: "FAB_SEW" }] };
  assert.equal(await checkWorkerScanGate(fakeDb(gone), "w", "FOAM"), null);
  assert.equal((await checkWorkerScanGate(fakeDb(gone), "w", "WEBBING")).code, "PUNCHED_OUT");
});

test("the phone is told what it may still complete, and that nothing is known when the read fails", async () => {
  const worker = { empNo: "HK3", name: "D", isOutsource: false };
  const scans = [{ departmentcode: "FOAM" }, { departmentcode: "FAB_SEW" }];
  assert.deepEqual(await phoneScanDay(fakeDb({ worker, att: { clockIn: "08:00" }, scans }), "w"), {});
  assert.deepEqual(await phoneScanDay(fakeDb({ worker, att: { clockIn: "08:00", clockOut: "20:00" }, scans }), "w"), { okDepts: ["FOAM", "FAB_SEW"] });
  assert.deepEqual(await phoneScanDay(fakeDb({ worker, att: { clockIn: "08:00", clockOut: "20:00" } }), "w"), { okDepts: [] });
  assert.deepEqual(await phoneScanDay(fakeDb({ worker: { ...worker, isOutsource: true } }), "w"), { outsource: true });
  // What has to come first is said before anybody taps Complete.
  assert.deepEqual(await phoneScanDay(fakeDb({ worker }), "w"), { first: "PUNCH_IN_FIRST" });
  assert.deepEqual(await phoneScanDay(fakeDb({ worker, att: { clockIn: "08:00" } }), "w"), { first: "DEPT_SCAN_FIRST" });
  assert.deepEqual(await phoneScanDay({ prepare: () => { throw new Error("no database"); } }, "w"), {});
});

test("the second person of a phone report: who worked there today, also after punch-out", async () => {
  const people = ["a", "b", "c", "o"].map((id) => ({ id, empNo: id === "o" ? "OSC1" : `HK${id}`, name: `N${id}` }));
  const punches = [["a", null], ["b", "20:00"], ["c", null], ["o", null]].map(([employeeId, clockOut]) => ({ employeeId, clockIn: "08:00", clockOut }));
  const scans = [["a", "FOAM"], ["b", "FOAM"], ["b", "WEBBING"], ["c", "FOAM"], ["c", "WEBBING"], ["o", "FOAM"]].map(([workerid, departmentcode]) => ({ workerid, departmentcode }));
  const at = async (dept) => (await loadWorkersAtDept(fakeDb({ people, punches, scans }), dept)).map((w) => w.id);
  assert.deepEqual(await at("FOAM"), ["a", "b"], "c moved on to Webbing while still at work");
  assert.deepEqual(await at("WEBBING"), ["b", "c"]);
});

test("all three phone scan-complete endpoints apply the gate, only to worker callers", () => {
  const src = readFileSync("src/api/routes/production-orders.ts", "utf8");
  assert.match(src, /checkWorkerScanGate\(db, workerId, scannedJc\.departmentCode\)/);
  assert.match(src, /checkWorkerScanGate\(db, workerId, deptCode\)/);
  assert.match(src, /checkWorkerScanGate\(db, workerId, null, \{ sharedDept: targetDept \}\)/);
  assert.equal((src.match(/if \(!ctxUserId\) \{\n\s+const gateFail = await checkWorkerScanGate/g) ?? []).length, 3);
  // The phone turns the answer into a card of its own (tests/scan-notices.test.mjs).
  const phone = readFileSync("src/pages/worker/scan.tsx", "utf8");
  assert.match(phone, /say\(refusalNotice\(t, j, hit\.jobCard\.departmentCode\), done\)/);
});
