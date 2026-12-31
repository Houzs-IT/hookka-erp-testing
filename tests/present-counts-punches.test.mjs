// ---------------------------------------------------------------------------
// present-counts-punches.test.mjs — owner 2026-12-20: the Employees card said
// "Present 4/40" while 11 workers had punched in. PRESENT came only from saved
// working-hour rows and job-card PICs, so a worker who had punched in and not yet
// out was missing until the office saved hours. It now also counts everyone with a
// clock-in in the range (whole-company view; a department / category filter cannot
// be answered from a punch). Hours and efficiency are unchanged.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../src/api/routes/department-performance.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("Present counts people with a clock-in in the range, in the whole-company view only", () => {
  assert.match(src, /if \(!departmentCode && !category && !team\) \{\n\s+try \{\n\s+const \{ getOrgId \} = await import\("\.\.\/lib\/tenant"\);/);
  assert.match(src, /FROM attendance_records WHERE date >= \? AND date <= \? AND clockIn IS NOT NULL AND orgId = \?/);
  // the punched ids join workerIds (names + employed set), never the per-day hours
  assert.match(src, /for \(const r of att\.results \?\? \[\]\) if \(r\.employeeId\) workerIds\.add\(r\.employeeId\);/);
  assert.ok(src.indexOf("clockIn IS NOT NULL") < src.indexOf("const employedPresent = new Set<string>()"), "punched ids are added before the employed set is built");
});

test("the cached payload is keyed v5 and a punch invalidates it", () => {
  assert.match(src, /const cacheKey = `v5&from=/);
  assert.match(src, /sourceTables: \[[^\]]*"attendance_records"[^\]]*\]/);
});

test("Present still can never exceed the employed headcount: only employedDuring workers are kept", () => {
  assert.match(src, /if \(employedDuring\(row, fromStr, toStr\)\) employedPresent\.add\(row\.id\);/);
});
