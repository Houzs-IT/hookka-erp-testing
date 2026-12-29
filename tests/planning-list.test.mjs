// Planning asks per tab for what that tab draws (src/lib/planning-list.ts). Whatever a
// tab counts or shows has to come out as it did from the whole list.
import test from "node:test";
import assert from "node:assert/strict";
import { PLANNING_PARTS, PLANNING_WORDS, packOrder, planningListUrl, planningPart, unpackOrders } from "../src/lib/planning-list.ts";
import { byDepartment, byWorker, finishedByDay, finishedWork, ofWorker, waitingWork, UNASSIGNED } from "../src/lib/planning-work.ts";
import { dueDatePatches } from "../src/lib/planning-actions.ts";
import { buildCapacity, buildLoading, PLAN_DEPARTMENTS } from "../src/pages/m/lib/planning-capacity.ts";
import { deptLabel, filterTracker, progressOf, segments, targetState } from "../src/pages/m/lib/planning-tracker.ts";

let n = 7;
const rnd = (k) => (n = (n * 48271) % 2147483647) % k;
const pick = (l) => l[rnd(l.length)];
const day = () => `2026-10-${String(1 + rnd(31)).padStart(2, "0")}`;
const NOW = new Date(2026, 9, 20, 10);
const DEPTS = [...PLAN_DEPARTMENTS.map((d) => d.code), "SOMETHING_NEW"];
const WORKERS = [["w1", "One"], ["w2", "Two"], ["w3", "Three"], [null, ""]];

// Every state a card can be in, dates that are missing and words nobody has listed among them.
const ORDERS = Array.from({ length: 300 }, (_, i) => ({
  id: `po-${i}`, poNo: `PO-${i}`, salesOrderId: `so-${i >> 1}`, salesOrderNo: `SO-${i >> 1}`, companySOId: pick(["", `C-${i}`]),
  customerPOId: pick(["", `REF ${i}`]), customerName: pick(["Alpha", "Beta"]), customerState: "KL",
  productCode: `P${i % 9}`, productName: `Product ${i % 9}`, itemCategory: pick(["SOFA", "BEDFRAME", "ACCESSORY"]),
  sizeLabel: "6FT", fabricCode: `F${i % 5}`, gapInches: pick([null, 0, 10]), divanHeightInches: 8, legHeightInches: null, specialOrder: "",
  targetEndDate: pick(["", day()]), hookkaExpectedDD: pick([null, day()]), quantity: 1,
  status: pick(["IN_PROGRESS", "PENDING", "COMPLETED", "ON_HOLD", "CANCELLED"]), currentDepartment: pick(DEPTS), progress: rnd(101),
  jobCards: Array.from({ length: rnd(12) }, (_, k) => {
    const [pic1Id, pic1Name] = pick(WORKERS), [pic2Id, pic2Name] = pick(WORKERS);
    return {
      id: `jc-${i}-${k}`, departmentCode: pick(DEPTS), dueDate: pick(["", day(), day()]), completedDate: pick([null, day(), day()]),
      status: pick(["WAITING", "IN_PROGRESS", "PAUSED", "BLOCKED", "COMPLETED", "TRANSFERRED", "CANCELLED", "SKIPPED"]),
      estMinutes: pick([0, 7, 12.5, 40]), wipQty: 1 + rnd(3), wipLabel: `Part ${k}`, pic1Id, pic1Name, pic2Id, pic2Name,
    };
  }),
}));
/** As it arrives in the browser. */
const sent = (part, dept) => unpackOrders(part, JSON.parse(JSON.stringify(ORDERS.map((o) => packOrder(part, o, dept)))));
const minutes = (work) => work.map((w) => w.minutes);
const plain = (map) => [...map];

test("Capacity and Loading count the same minutes from their own list", () => {
  const load = sent("load");
  const span = ["2026-10-05", "2026-10-25"];
  assert.ok(finishedWork(ORDERS, ...span).length > 100 && waitingWork(ORDERS, span[1]).length > 100);
  for (const count of [
    (o) => minutes(finishedWork(o, ...span)),
    (o) => minutes(waitingWork(o, span[1])),
    (o) => plain(finishedByDay(o, ["2026-10-05", "2026-10-06", "2026-10-07"])),
    (o) => plain(byDepartment(finishedWork(o, ...span))),
    (o) => plain(byDepartment(waitingWork(o, span[1]))),
    ...["day", "week", "month"].map((scope) => (o) => buildCapacity(o, scope, new Set(), NOW)),
  ]) assert.deepEqual(count(load), count(ORDERS));
});

test("a department's drill-down shows the same people and cards", () => {
  const of = (list) => list.map(({ order, jc, minutes: m }) => [order.id, order.poNo, order.productCode, order.productName, order.customerName, jc.id, jc.wipLabel, jc.status, jc.pic1Name, jc.pic2Name, m]);
  let cards = 0;
  for (const dept of DEPTS) {
    const people = sent("people", dept);
    for (const work of [(o) => finishedWork(o, "2026-10-01", "2026-10-31", dept), (o) => waitingWork(o, "2026-10-31", dept)]) {
      assert.deepEqual(byWorker(work(people)), byWorker(work(ORDERS)));
      for (const who of ["w1", "w2", "w3", UNASSIGNED]) assert.deepEqual(of(ofWorker(work(people), who)), of(ofWorker(work(ORDERS), who)));
      cards += work(people).length;
    }
    if (dept === "SOMETHING_NEW") continue;
    for (const cat of ["ALL", "SOFA", "BEDFRAME"]) assert.deepEqual(buildLoading(people, dept, cat, new Set(), NOW), buildLoading(ORDERS, dept, cat, new Set(), NOW));
  }
  assert.ok(cards > 300);
});

test("the tracker's rows, and the cards its due date change reaches, are the same", () => {
  const tracker = sent("tracker");
  const fields = PLANNING_PARTS.tracker.order;
  tracker.forEach((o, i) => {
    const whole = ORDERS[i];
    for (const f of fields) assert.deepEqual(o[f], whole[f], f);
    o.jobCards.forEach((jc, k) => {
      const was = whole.jobCards[k];
      const done = was.status === "COMPLETED" || was.status === "TRANSFERRED";
      const shown = (c) => (done ? c.completedDate || c.dueDate : c.dueDate);
      assert.deepEqual([jc.id, jc.departmentCode, jc.status, shown(jc)], [was.id, was.departmentCode, was.status, shown(was)]);
    });
    assert.deepEqual([segments(o), progressOf(o), deptLabel(o), targetState(o, NOW)], [segments(whole), progressOf(whole), deptLabel(whole), targetState(whole, NOW)]);
  });
  for (const cat of ["ALL", "SOFA", "BEDFRAME", "LATE"]) for (const q of ["", "alpha", "ref 1", "product 3"]) {
    assert.deepEqual(filterTracker(tracker, q, cat, NOW).map((o) => o.id), filterTracker(ORDERS, q, cat, NOW).map((o) => o.id));
  }
  for (const dept of ["ALL", "FOAM"]) assert.deepEqual(dueDatePatches(tracker, dept, "2026-11-01"), dueDatePatches(ORDERS, dept, "2026-11-01"));
});

// A copy saved in a browser before a release is unpacked by the code of after it.
test("the lists may only grow at their end", () => {
  const starts = (list, was) => assert.deepEqual(list.slice(0, was.length), was);
  const card = ["departmentCode", "status", "dueDate", "completedDate"];
  starts(PLANNING_PARTS.load.order, ["status", "itemCategory"]);
  starts(PLANNING_PARTS.load.card, [...card, "estMinutes", "wipQty"]);
  starts(PLANNING_PARTS.people.order, ["status", "itemCategory", "id", "poNo", "productCode", "productName", "customerName"]);
  starts(PLANNING_PARTS.people.card, [...card, "estMinutes", "wipQty", "id", "wipLabel", "pic1Id", "pic1Name", "pic2Id", "pic2Name"]);
  starts(PLANNING_PARTS.tracker.order, [
    "status", "itemCategory", "id", "poNo", "productCode", "productName", "customerName", "salesOrderId", "salesOrderNo", "companySOId", "customerPOId",
    "customerState", "sizeLabel", "fabricCode", "gapInches", "divanHeightInches", "legHeightInches", "specialOrder", "targetEndDate", "hookkaExpectedDD", "currentDepartment", "progress",
  ]);
  starts(PLANNING_PARTS.tracker.card, [...card, "id"]);
  starts(PLANNING_WORDS, [
    "FAB_CUT", "FAB_SEW", "WOOD_CUT", "FOAM_CUTTING", "FOAM", "FIBRE", "FRAMING", "WEBBING", "UPHOLSTERY", "PACKING",
    "WAITING", "IN_PROGRESS", "PAUSED", "BLOCKED", "COMPLETED", "TRANSFERRED",
  ]);
  assert.deepEqual([planningPart("people"), planningPart("toString"), planningPart(undefined)], ["people", null, null]);
  // Saves anywhere renew every list that begins with this address.
  assert.ok(planningListUrl("people", "FAB_CUT").startsWith("/api/production-orders?"));
});
