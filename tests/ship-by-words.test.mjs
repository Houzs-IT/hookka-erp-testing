// "Ship by date" groups and words, one file for the computer's tab and the phone's screen.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { byShipDate, piecePlaces, whyLine } = await import("../src/lib/ship-by.ts");

const row = (over) => ({ soId: "x", soNo: "SO", customer: "C", dueDate: null, pieces: [], stepDue: null, dueInWorkdays: null, gateDept: "FRAMING", pace: "ON_PACE", ...over });

test("orders are grouped by the day they must leave; ready ones are left out", () => {
  // 2026-12-30 is a Wednesday, so this week ends on Sunday 3 January.
  const at = (soId, dueDate, pace = "ON_PACE") => row({ soId, dueDate, pace });
  const got = byShipDate([
    at("late", "2026-12-29"), at("today", "2026-12-30"), at("sunday", "2027-01-03"), at("monday", "2027-01-04"),
    at("next", "2027-01-10"), at("later", "2027-01-11"), at("none", null), at("ready", "2026-12-30", "READY"),
  ], "2026-12-30").map((g) => [g.key, g.rows.map((r) => r.soId).join()]);
  assert.deepEqual(got, [["overdue", "late"], ["today", "today"], ["week", "sunday"], ["nextweek", "monday,next"], ["later", "later"], ["nodate", "none"]]);
});

test("the reason names the department and the day", () => {
  assert.equal(whyLine(row({})), null);
  assert.equal(whyLine(row({ pace: "BEHIND", dueInWorkdays: -1 })), "1 working day past the delivery date, still at Framing.");
  assert.equal(whyLine(row({ pace: "BEHIND", dueInWorkdays: 3, stepDue: "2026-12-29" })), "Still at Framing, which should be done by 29/12/2026.");
  assert.equal(whyLine(row({ pace: "TIGHT", dueInWorkdays: 3, stepDue: "2026-12-31" })), "At Framing, to be done by 31/12/2026.");
});

test("pieces: finished ones counted, open ones by department", () => {
  const p = (currentDept, status = "IN_PROGRESS") => ({ poNo: "1", productCode: "P", currentDept, status });
  assert.deepEqual(piecePlaces([p("FRAMING"), p("FRAMING"), p(null, "PENDING"), p(null, "COMPLETED")]), { done: 1, places: ["2 at Framing", "Not started"] });
});

test("the phone offers it, from the same read and the same words", () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  for (const f of ["src/pages/planning/ShipRunway.tsx", "src/pages/m/screens/planning/ShipByScreen.tsx"]) {
    assert.match(read(f), /"\/api\/planning\/runway", 5/);
    assert.match(read(f), /byShipDate[^\n]*from "@\/lib\/ship-by"/);
  }
  assert.match(read("src/pages/m/screens/planning/PlanningScreen.tsx"), /screen === "ship-by"/);
});
