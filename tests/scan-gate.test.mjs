// Worker phone: a job card can be scanned at any time, also without a punch and
// after punch-out (owner 2026-12-27: 「我要就算没有打卡也是可以 scan 这个 job card」).
// Only on shift does the department rule of 2026-11-17 stay: the card has to be of
// the department they are in. A punch puts them in their own one (owner 2026-12-27),
// a department QR in another. Outsource exempt.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decideScanGate, decideSharedScan, checkWorkerScanGate, loadWorkersAtDept, phoneScanDay, workedAtDept } from "../src/api/lib/scan-gate.ts";

const base = { isOutsource: false, clockIn: "08:01", clockOut: null, deptScans: ["FAB_SEW"], cardDept: "FAB_SEW" };

test("punched in + scanned this department → allowed", () => {
  assert.equal(decideScanGate(base), null);
  assert.equal(decideScanGate({ ...base, cardDept: "fab_sew " }), null);
});

// Owner 2026-12-27: whoever is in Warehouse for the hours does not finish WIP there.
test("shared Sew / Upholstery sticker: on shift the half they are in, and neither from another department", () => {
  const at = (deptScans, more = {}) => ({ ...base, deptScans, ...more });
  for (const own of ["FAB_SEW", "UPHOLSTERY"]) {
    for (const [here, half] of [["FAB_SEW", "FAB_SEW"], ["fab_cut ", "FAB_SEW"], ["UPHOLSTERY", "UPHOLSTERY"]]) {
      assert.deepEqual(decideSharedScan(at([here]), own), { dept: half, refused: null }, `${own} in ${here}`);
      assert.deepEqual(decideSharedScan(at([], { homeDept: here }), own), { dept: half, refused: null }, `${own}, punched in at ${here}`);
      assert.deepEqual(decideSharedScan(at(["WAREHOUSING", here]), own), { dept: half, refused: null }, "the last QR says where they are");
    }
    for (const here of ["WAREHOUSING", "REPAIR", "MAINTENANCE", "R_AND_D", "FRAMING", "WEBBING", "PACKING"]) {
      for (const day of [at([here]), at([own, here]), at([], { homeDept: here })]) {
        const r = decideSharedScan(day, own);
        assert.deepEqual([r.dept, r.refused.code, r.refused.currentDept, r.refused.cardDept], [own, "WRONG_DEPT", here, own]);
      }
    }
    // Nothing is asked off shift or of an outsource worker: their own half.
    for (const day of [{ clockIn: null }, { clockOut: "20:00" }, { isOutsource: true }]) {
      for (const deptScans of [[], ["WAREHOUSING"], ["FAB_SEW"], ["UPHOLSTERY"]]) {
        assert.deepEqual(decideSharedScan(at(deptScans, day), own), { dept: own, refused: null });
      }
    }
    assert.equal(decideSharedScan(at([]), own).refused.code, "DEPT_SCAN_FIRST", "no department on their record");
  }
});

test("off shift every card goes: no punch today, no department QR, any department", () => {
  for (const day of [
    { clockIn: null }, { clockIn: "" }, { clockIn: "  " }, { clockIn: null, clockOut: "20:00" }, // no punch
    { clockOut: "20:00" }, // gone home
  ]) {
    for (const deptScans of [[], ["FAB_SEW"], ["WEBBING", "FOAM"]]) {
      for (const cardDept of ["FAB_SEW", "UPHOLSTERY", "PACKING"]) {
        assert.equal(decideScanGate({ ...base, ...day, deptScans, cardDept }), null, JSON.stringify({ day, deptScans, cardDept }));
      }
    }
  }
});

test("punched in, no department QR yet → they are in their own department", () => {
  const punched = { ...base, deptScans: [], homeDept: "webbing " };
  assert.equal(decideScanGate({ ...punched, cardDept: "WEBBING" }), null);
  const other = decideScanGate({ ...punched, cardDept: "FOAM" });
  assert.deepEqual([other.code, other.currentDept, other.cardDept], ["WRONG_DEPT", "WEBBING", "FOAM"]);
  // A QR moves them: from then on it is the scanned department, not their own.
  const moved = { ...punched, deptScans: ["FOAM"] };
  assert.equal(decideScanGate({ ...moved, cardDept: "FOAM" }), null);
  assert.equal(decideScanGate({ ...moved, cardDept: "WEBBING" }).code, "WRONG_DEPT");
});

test("punched in, no QR and no department on the record → DEPT_SCAN_FIRST", () => {
  for (const homeDept of [undefined, null, "", "  "]) {
    assert.equal(decideScanGate({ ...base, deptScans: [], homeDept }).code, "DEPT_SCAN_FIRST");
  }
});

test("card of another department than the last scan → WRONG_DEPT, in department names", () => {
  const r = decideScanGate({ ...base, deptScans: ["FAB_SEW", "FAB_CUT"] });
  assert.equal(r.code, "WRONG_DEPT");
  assert.deepEqual([r.currentDept, r.cardDept], ["FAB_CUT", "FAB_SEW"]); // the phone says it in its own language
  assert.match(r.error, /belongs to Fabric Sewing, but you are working in Fabric Cutting now\. Scan the Fabric Sewing QR first/);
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
        if (/FROM dept_scan_events/.test(sql)) { if (rows.scanThrows) throw rows.scanThrows === true ? new Error("no table") : rows.scanThrows; return { results: rows.scans ?? [] }; }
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
  assert.equal(await checkWorkerScanGate(fakeDb({ worker: staff }), "w", "FAB_SEW"), null, "no punch today");
  assert.equal((await checkWorkerScanGate(fakeDb({ worker: staff, att: { clockIn: "08:00" }, scanThrows: true }), "w", "FAB_SEW")).code, "DEPT_SCAN_FIRST");
  assert.equal(await checkWorkerScanGate(fakeDb({ worker: staff, att: { clockIn: "08:00" }, scans: [{ departmentcode: "FAB_SEW" }] }), "w", "FAB_SEW"), null);
  // Their own department: the one on today's punch, else the one on their record.
  for (const [worker, att, dept] of [
    [{ ...staff, departmentCode: "FAB_SEW" }, { clockIn: "08:00", departmentCode: "" }, "FAB_SEW"],
    [{ ...staff, department_code: "FAB_SEW" }, { clock_in: "08:00", department_code: "WEBBING" }, "WEBBING"],
  ]) {
    assert.equal(await checkWorkerScanGate(fakeDb({ worker, att, scanThrows: true }), "w", dept), null);
    assert.equal((await checkWorkerScanGate(fakeDb({ worker, att }), "w", "FOAM")).currentDept, dept);
  }
  const gone = { worker: staff, att: { clock_in: "08:00", clock_out: "20:00" }, scans: [{ departmentcode: "FOAM" }, { departmentcode: "FAB_SEW" }] };
  for (const dept of ["FOAM", "WEBBING"]) assert.equal(await checkWorkerScanGate(fakeDb(gone), "w", dept), null, "gone home");
});

test("a busy database is not \"no department QR scanned\"", async () => {
  // Of Foam Bonding, helping in Webbing: their QR scan could not be read.
  const busy = Object.assign(new Error("Timed out while waiting for an open slot in the pool."), { code: "58000" });
  const rows = { worker: { empNo: "HK3", name: "D", departmentCode: "FOAM" }, att: { clockIn: "08:00" }, scanThrows: busy };
  await assert.rejects(checkWorkerScanGate(fakeDb(rows), "w", "WEBBING"), busy, "try again, not WRONG_DEPT");
  assert.deepEqual(await phoneScanDay(fakeDb(rows), "w", "UPHOLSTERY"), { sharedDept: "UPHOLSTERY", unknown: true });
});

test("the phone is told whether they are on shift, and that nothing is known when the read fails", async () => {
  const worker = { empNo: "HK3", name: "D", isOutsource: false };
  const scans = [{ departmentcode: "FOAM" }, { departmentcode: "FAB_SEW" }, { departmentcode: "FOAM" }];
  const told = (rows) => phoneScanDay(fakeDb({ worker, ...rows }), "w", "UPHOLSTERY");
  const own = { sharedDept: "UPHOLSTERY" }; // their half of a shared Sew / Upholstery sticker
  assert.deepEqual(await told({ att: { clockIn: "08:00" }, scans }), own);
  assert.deepEqual(await told({ att: { clockIn: "08:00" }, scans: [{ departmentcode: "FAB_SEW" }] }), { sharedDept: "FAB_SEW" }, "helping in Fabric Sewing now");
  assert.deepEqual(await told({ att: { clockIn: "08:00" } }), { ...own, first: "DEPT_SCAN_FIRST" }, "said before anybody taps Complete");
  assert.deepEqual(await told({ worker: { ...worker, departmentCode: "FOAM" }, att: { clockIn: "08:00" } }), own, "a punch puts them in their own department");
  assert.deepEqual(await told({}), { ...own, offShift: "notIn" });
  assert.deepEqual(await told({ att: { clockIn: "08:00", clockOut: "20:00" }, scans }), { ...own, offShift: "out", depts: ["FOAM", "FAB_SEW"] });
  assert.deepEqual(await told({ att: { clockIn: "08:00", clockOut: "20:00" } }), { ...own, offShift: "out" });
  assert.deepEqual(await told({ worker: { ...worker, isOutsource: true } }), { ...own, outsource: true });
  assert.deepEqual(await phoneScanDay({ prepare: () => { throw new Error("no database"); } }, "w", "UPHOLSTERY"), { ...own, unknown: true });
});

test("the second person of a phone report: who worked there today, also after punch-out", async () => {
  const people = ["a", "b", "c", "o"].map((id) => ({ id, empNo: id === "o" ? "OSC1" : `HK${id}`, name: `N${id}` }));
  const punches = [["a", null], ["b", "20:00"], ["c", null], ["o", null]].map(([employeeId, clockOut]) => ({ employeeId, clockIn: "08:00", clockOut }));
  assert.equal(workedAtDept({ isOutsource: false, clockIn: null, clockOut: null, deptScans: ["FOAM"] }, "FOAM"), false, "no punch: not at work today");
  const scans = [["a", "FOAM"], ["b", "FOAM"], ["b", "WEBBING"], ["c", "FOAM"], ["c", "WEBBING"], ["o", "FOAM"]].map(([workerid, departmentcode]) => ({ workerid, departmentcode }));
  const at = async (dept) => (await loadWorkersAtDept(fakeDb({ people, punches, scans }), dept)).map((w) => w.id);
  assert.deepEqual(await at("FOAM"), ["a", "b"], "c moved on to Webbing while still at work");
  assert.deepEqual(await at("WEBBING"), ["b", "c"]);
  // Without any department QR they are in their own department, also after punch-out.
  const own = [{ ...people[0], departmentCode: "FOAM" }, { ...people[1], department_code: "FOAM" }, { ...people[2], departmentCode: "WEBBING" }, { ...people[3], departmentCode: "FOAM" }];
  assert.deepEqual((await loadWorkersAtDept(fakeDb({ people: own, punches }), "FOAM")).map((w) => w.id), ["a", "b"]);
});

test("all three phone scan-complete endpoints apply the gate, only to worker callers", () => {
  const src = readFileSync("src/api/routes/production-orders.ts", "utf8");
  assert.match(src, /checkWorkerScanGate\(read, workerId, scannedJc\.departmentCode \?\? ""\)/);
  assert.match(src, /checkWorkerScanGate\(read, workerId, deptCode\)/);
  assert.equal((src.match(/if \(!ctxUserId\) \{\n\s+const gateFail = await checkWorkerScanGate/g) ?? []).length, 2);
  // The shared Sew / Upholstery sticker has no "any department will do" any more.
  assert.match(src, /if \(!ctxUserId\) \{\n\s+const now = await sharedScanGate\(read, workerId, targetDept\);\n\s+if \(now\.refused\) return/);
  // The phone turns the answer into a card of its own (tests/scan-notices.test.mjs).
  const phone = readFileSync("src/pages/worker/scan.tsx", "utf8");
  assert.match(phone, /say\(refusalNotice\(t, j, hit\.jobCard\.departmentCode\), done\)/);
});
