// m-production-phase10.test.mjs — Phase 10 phone fixes for Production detail, the
// Production list tiles and Outsource. Pure rules are imported; wiring is pinned by
// reading the source (same style as m-planning.test.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { orderInfoRows, cardLine, referenceIsDuplicate } from "../src/pages/m/lib/production-detail.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const fmt = (iso) => iso.slice(8, 10) + "/" + iso.slice(5, 7);
const full = (iso) => iso;

const DOC = {
  productName: "Hilton Bedframe", productCode: "HB-1", quantity: 1, customerName: "ACME",
  customerPOId: "HC-PO-2610-440", customerSO: "HC-SO-011884", customerReference: "HC-SO-011884",
  itemCategory: "BEDFRAME", fabricCode: "PC151-12", sizeLabel: "Queen", gapInches: 6, divanHeightInches: 10, legHeightInches: 4,
  specialOrder: "Nylon Fabric; 5568 Backrest", customerState: "KL", notes: "Handle with care", progress: 91.4, rackingNumber: "R-12",
};

test("Order info: PIC and QC Status rows are gone (neither is a production-order field)", () => {
  const labels = orderInfoRows(DOC, full, "2026-11-29").map((r) => r[0]);
  assert.ok(!labels.includes("PIC"));
  assert.ok(!labels.includes("QC Status"));
  const SCREEN = read("src/pages/m/screens/ProductionDetailScreen.tsx");
  assert.doesNotMatch(SCREEN, /qcStatus|"PIC"/);
});

test("Order info: floor details appear when present and are skipped when empty", () => {
  const rows = Object.fromEntries(orderInfoRows(DOC, full, "2026-11-29"));
  assert.equal(rows.Category, "Bedframe");
  assert.equal(rows.Fabric, "PC151-12");
  assert.equal(rows.Size, "Queen");
  assert.equal(rows.Gap, '6"');
  assert.equal(rows["Divan height"], '10"');
  assert.equal(rows["Leg height"], '4"');
  assert.equal(rows["Special order"], "Nylon Fabric; 5568 Backrest");
  assert.equal(rows.State, "KL");
  assert.equal(rows["Racking #"], "R-12");
  assert.equal(rows.Progress, "91%");
  assert.equal(rows.Notes, "Handle with care");
  const bare = orderInfoRows({ productName: "X", quantity: 2 }, full, "").map((r) => r[0]);
  for (const k of ["Category", "Fabric", "Size", "Gap", "Divan height", "Leg height", "Special order", "State", "Racking #", "Progress", "Notes"]) {
    assert.ok(!bare.includes(k), `${k} should be skipped when empty`);
  }
  assert.equal(orderInfoRows({ gapInches: 0 }, full, "").some((r) => r[0] === "Gap"), false);
});

test("Order info: Reference is hidden only when it repeats Customer SO", () => {
  const dup = orderInfoRows(DOC, full, "").map((r) => r[0]);
  assert.ok(dup.includes("Customer SO") && !dup.includes("Reference"));
  const diff = Object.fromEntries(orderInfoRows({ ...DOC, customerReference: "REF-9" }, full, ""));
  assert.equal(diff.Reference, "REF-9");
  const none = Object.fromEntries(orderInfoRows({ ...DOC, customerReference: "" }, full, ""));
  assert.equal(none.Reference, "—");
  assert.equal(referenceIsDuplicate("", ""), false);
  assert.equal(referenceIsDuplicate(" ab-1 ", "AB-1"), true);
});

test("Stage Timeline carries the job-card line (sent, due, estimate, WIP), no separate block", () => {
  const line = cardLine({ wipLabel: "Frame A", status: "IN_PROGRESS", distributedAt: "2026-11-03T02:00:00Z", dueDate: "2026-11-05", estMinutes: 45, prerequisiteMet: true }, fmt);
  assert.equal(line, "Frame A · In progress · Sent 03/11 · Due 05/11 · 45 min");
  assert.equal(cardLine({ status: "WAITING", dueDate: "2026-11-05", prerequisiteMet: false }, fmt), "Waiting · Not sent · Due 05/11 · Earlier stage open");
  // A card already in progress is not "waiting on" an earlier stage, whatever its prerequisite flag says.
  assert.equal(cardLine({ status: "IN_PROGRESS", prerequisiteMet: false, estMinutes: 5 }, fmt), "In progress · Not sent · 5 min");
  // Finished cards do not nag about being unsent or due.
  assert.equal(cardLine({ wipLabel: "Seat", status: "COMPLETED", dueDate: "2026-11-05", estMinutes: 30 }, fmt), "Seat · Done · 30 min");
  const SCREEN = read("src/pages/m/screens/ProductionDetailScreen.tsx");
  assert.match(SCREEN, /cards:\s*\n?\s*kind === "skipped"/);
  assert.match(read("src/pages/m/components/StageTimeline.tsx"), /cards\?: string\[\]/);
  assert.doesNotMatch(SCREEN, /aria-label="Job cards"/); // no duplicated block
});

test("Production list: overdue tiles keep the owner rule; sofa shows sets AND pieces; Paused chip stays", () => {
  const S = read("src/pages/m/screens/ProductionScreen.tsx");
  assert.match(S, /unit: "pieces overdue"/);
  assert.match(S, /unit: "sets overdue"/);
  assert.match(S, /sofaIds\.size/);
  assert.match(S, /Sofa counts sets/);
  // PAUSED is a valid production-order status (shared type, tokens and server live-status lists), so the chip stays.
  assert.match(S, /STATUS_FILTERS = \["PENDING", "IN_PROGRESS", "ON_HOLD", "PAUSED"\]/);
  assert.match(read("src/pages/production/types.ts"), /"ON_HOLD"\|"CANCELLED"\|"PAUSED"/);
  assert.match(read("src/api/routes/promise-date.ts"), /'ON_HOLD','PAUSED'/);
  // The server rule it mirrors is untouched: bedframe pieces, sofa sets.
  const API = read("src/api/routes/production-orders.ts");
  assert.match(API, /BEDFRAME = overdue PIECES/);
  assert.match(API, /SOFA = overdue SETS/);
});

test("Outsource 'Updated hh:mm' uses the Malaysia clock, not the device clock", () => {
  const S = read("src/pages/m/screens/OutsourceIssueScreen.tsx");
  assert.match(S, /mytWallClock\(\)/);
  assert.match(S, /getUTCHours\(\)/);
  assert.doesNotMatch(S, /getHours\(\)|getMinutes\(\)/);
});

test("Capacity window stays 12 working days (owner-approved), equal to the dashboard constant", () => {
  assert.match(read("src/pages/m/lib/planning-capacity.ts"), /ROLLING_WINDOW_DAYS = 12/);
  assert.match(read("src/api/routes/dashboard-overview.ts"), /CAPACITY_WORKING_DAYS = 12/);
});

test("a stage filled from dead stock says so", () => {
  const src = read("src/pages/m/screens/ProductionDetailScreen.tsx");
  assert.ok(src.includes('str(j, "fromSpare")'));
  assert.ok(src.includes('fromStock ? "Dead stock" : ""'));
});
