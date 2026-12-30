// ---------------------------------------------------------------------------
// ship-runway.test.mjs — the "what ships, by delivery date" pace rule.
// One rule, tested at the maths and at the report builder (SQL stub).
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import {
  workdaysUntil,
  remainingLeadDaysFor,
  paceOf,
  buildShipRunway,
} from "../src/api/lib/ship-runway.ts";

const H = new Set(); // no holidays unless a test says so

test("workdaysUntil counts Mon-Sat and skips Sundays and holidays", () => {
  // Fri 2026-12-25 -> Mon 2026-12-28: Sat 26 counts, Sun 27 does not, Mon 28 counts.
  assert.equal(workdaysUntil("2026-12-25", "2026-12-28", H), 2);
  // Same day = 0 full working days left.
  assert.equal(workdaysUntil("2026-12-25", "2026-12-25", H), 0);
  // A holiday drops out.
  assert.equal(workdaysUntil("2026-12-25", "2026-12-28", new Set(["2026-12-26"])), 1);
  // Past dates come back negative.
  assert.equal(workdaysUntil("2026-12-28", "2026-12-25", H), -2);
});

const LEAD = {
  BEDFRAME: { FAB_CUT: 1, FAB_SEW: 1, WOOD_CUT: 2, FOAM_CUTTING: 0, FOAM: 1, FIBRE: 0, FRAMING: 2, WEBBING: 1, UPHOLSTERY: 2, PACKING: 1 },
  SOFA: { FAB_CUT: 1, FAB_SEW: 1, WOOD_CUT: 2, FOAM_CUTTING: 0, FOAM: 1, FIBRE: 0, FRAMING: 2, WEBBING: 1, UPHOLSTERY: 2, PACKING: 1 },
};

test("remainingLeadDaysFor sums from the current department to the end", () => {
  assert.equal(remainingLeadDaysFor(null, "BEDFRAME", LEAD), 11);       // not started: whole chain
  assert.equal(remainingLeadDaysFor("FAB_CUT", "BEDFRAME", LEAD), 11);  // current dept still owes its day
  assert.equal(remainingLeadDaysFor("UPHOLSTERY", "SOFA", LEAD), 3);    // 2 + packing 1
  assert.equal(remainingLeadDaysFor("PACKING", "SOFA", LEAD), 1);
  assert.equal(remainingLeadDaysFor("NO_SUCH", "ACCESSORY", LEAD), 11); // unknown dept + category falls back
});

test("paceOf draws the line exactly where the words say", () => {
  assert.equal(paceOf({ remainingLeadDays: 5, dueInWorkdays: 4, allDone: false }), "BEHIND");
  assert.equal(paceOf({ remainingLeadDays: 5, dueInWorkdays: 5, allDone: false }), "TIGHT");
  assert.equal(paceOf({ remainingLeadDays: 5, dueInWorkdays: 6, allDone: false }), "TIGHT");
  assert.equal(paceOf({ remainingLeadDays: 5, dueInWorkdays: 7, allDone: false }), "ON_PACE");
  assert.equal(paceOf({ remainingLeadDays: 5, dueInWorkdays: null, allDone: false }), "NO_DATE");
  assert.equal(paceOf({ remainingLeadDays: 0, dueInWorkdays: null, allDone: true }), "READY");
});

// ── report builder on a SQL stub ── (keys as the driver answers: camelCase)
function makeDb(pieceRows) {
  return {
    prepare(sql) {
      return {
        bind() {
          return {
            async all() {
              if (/FROM production_orders po/.test(sql)) return { results: pieceRows };
              if (/production_lead_times|lead_time/i.test(sql)) return { results: [] }; // loader falls back to defaults
              if (/holiday/i.test(sql)) return { results: [] };
              return { results: [] };
            },
            async first() { return null; },
            async run() { throw new Error("runway must never write"); },
          };
        },
      };
    },
  };
}

test("buildShipRunway groups pieces per order, takes the slowest gate, sorts worst first", async () => {
  const db = makeDb([
    // SO-A: two pieces, one at UPHOLSTERY (3 left), one done -> remaining 3; due in 2 workdays -> BEHIND
    { soId: "so-a", soNo: "SO-A", customer: "C1", dd: "2026-12-29", poNo: "A-1", productCode: "P1", currentDepartment: "UPHOLSTERY", status: "SENT", itemCategory: "SOFA" },
    { soId: "so-a", soNo: "SO-A", customer: "C1", dd: "2026-12-29", poNo: "A-2", productCode: "P2", currentDepartment: "PACKING", status: "COMPLETED", itemCategory: "SOFA" },
    // SO-B: all done -> READY
    { soId: "so-b", soNo: "SO-B", customer: "C2", dd: "2026-12-30", poNo: "B-1", productCode: "P3", currentDepartment: "PACKING", status: "COMPLETED", itemCategory: "BEDFRAME" },
    // SO-C: no date, not started -> NO_DATE, remaining = whole chain
    { soId: "so-c", soNo: "SO-C", customer: "C3", dd: null, poNo: "C-1", productCode: "P4", currentDepartment: null, status: "PENDING", itemCategory: "BEDFRAME" },
  ]);
  // Mon 2026-12-28 as today: 29th = Tue (1 workday), so dueIn=1 < remaining 3.
  const rows = await buildShipRunway(db, "2026-12-28");
  assert.equal(rows.length, 3);
  const a = rows.find((r) => r.soId === "so-a");
  assert.equal(a.pace, "BEHIND");
  assert.equal(a.remainingLeadDays, 3);
  assert.equal(a.gateDept, "UPHOLSTERY");
  assert.equal(a.dueInWorkdays, 1);
  assert.equal(rows.find((r) => r.soId === "so-b").pace, "READY");
  const c = rows.find((r) => r.soId === "so-c");
  assert.equal(c.pace, "NO_DATE");
  assert.equal(c.remainingLeadDays, 11);
  // dated rows come before the undated one
  assert.equal(rows[rows.length - 1].soId, "so-c");
});
