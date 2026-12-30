// ---------------------------------------------------------------------------
// ship-runway.test.mjs — the "what ships, by delivery date" pace rule.
// One rule, tested at the maths and at the report builder (SQL stub).
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import {
  workdaysUntil,
  daysBeforeDelivery,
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

// The shape of the real table: each number counts back from the delivery date.
const LEAD = {
  BEDFRAME: { FAB_CUT: 7, FAB_SEW: 5, WOOD_CUT: 4, FOAM_CUTTING: 0, FOAM: 3, FIBRE: 0, FRAMING: 3, WEBBING: 3, UPHOLSTERY: 2, PACKING: 2 },
  SOFA: { FAB_CUT: 10, FAB_SEW: 8, WOOD_CUT: 7, FOAM_CUTTING: 0, FOAM: 5, FIBRE: 0, FRAMING: 6, WEBBING: 6, UPHOLSTERY: 4, PACKING: 3 },
};

test("the days are each counted back from the delivery date, never added up", () => {
  assert.equal(daysBeforeDelivery("FAB_CUT", "BEDFRAME", LEAD), 7); // added up it was 29
  assert.equal(daysBeforeDelivery(null, "SOFA", LEAD), 10);          // not started
  assert.equal(daysBeforeDelivery("UPHOLSTERY", "SOFA", LEAD), 4);
  assert.equal(daysBeforeDelivery("PACKING", "SOFA", LEAD), 3);
  assert.equal(daysBeforeDelivery("FOAM_CUTTING", "SOFA", LEAD), 6); // goes with what follows
  assert.equal(daysBeforeDelivery("NO_SUCH", "ACCESSORY", LEAD), 7); // falls back
});

test("paceOf draws the line exactly where the words say", () => {
  const at = (stepDue, dueDate = "2027-01-10") => paceOf({ stepDue, dueDate, today: "2026-12-30", allDone: false });
  assert.equal(at("2026-12-29"), "BEHIND");
  assert.equal(at("2026-12-30"), "TIGHT");
  assert.equal(at("2026-12-31"), "TIGHT");
  assert.equal(at("2027-01-01"), "ON_PACE");
  assert.equal(at("2027-01-05", "2026-12-29"), "BEHIND"); // past the customer's date
  assert.equal(at(null, null), "NO_DATE");
  assert.equal(paceOf({ stepDue: null, dueDate: null, today: "2026-12-30", allDone: true }), "READY");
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
    // SO-A: two pieces, one at UPHOLSTERY (2 days before delivery = 27th), one done -> BEHIND on the 28th
    { soId: "so-a", soNo: "SO-A", customer: "C1", dd: "2026-12-29", poNo: "A-1", productCode: "P1", currentDepartment: "UPHOLSTERY", status: "SENT", itemCategory: "SOFA" },
    { soId: "so-a", soNo: "SO-A", customer: "C1", dd: "2026-12-29", poNo: "A-2", productCode: "P2", currentDepartment: "PACKING", status: "COMPLETED", itemCategory: "SOFA" },
    // SO-B: all done -> READY
    { soId: "so-b", soNo: "SO-B", customer: "C2", dd: "2026-12-30", poNo: "B-1", productCode: "P3", currentDepartment: "PACKING", status: "COMPLETED", itemCategory: "BEDFRAME" },
    // SO-C: no date, not started -> NO_DATE
    { soId: "so-c", soNo: "SO-C", customer: "C3", dd: null, poNo: "C-1", productCode: "P4", currentDepartment: null, status: "PENDING", itemCategory: "BEDFRAME" },
  ]);
  const rows = await buildShipRunway(db, "2026-12-28");
  assert.equal(rows.length, 3);
  const a = rows.find((r) => r.soId === "so-a");
  assert.equal(a.pace, "BEHIND");
  assert.equal(a.stepDue, "2026-12-27");
  assert.equal(a.gateDept, "UPHOLSTERY");
  assert.equal(a.dueInWorkdays, 1);
  assert.equal(rows.find((r) => r.soId === "so-b").pace, "READY");
  const c = rows.find((r) => r.soId === "so-c");
  assert.equal(c.pace, "NO_DATE");
  assert.equal(c.stepDue, null);
  // dated rows come before the undated one
  assert.equal(rows[rows.length - 1].soId, "so-c");
});
