import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { filterCustomersByProduction, summarizeOverdueSets, summarizeUpcomingDue, todayInMalaysia } from "../src/api/lib/customer-overdue-sets.ts";

const today = "2026-11-05";
const row = (overrides) => ({
  soId: "so-1",
  soNo: "SO-1",
  customerPo: null,
  customerState: null,
  customerId: "cust-a",
  customerName: "Customer A",
  customerDeliveryDate: "2026-11-01",
  orderedSets: 3,
  dispatchedSets: 0,
  ...overrides,
});

test("remaining sets are ordered minus dispatched", () => {
  const summary = summarizeOverdueSets([row({ orderedSets: 5, dispatchedSets: 2 })], today);
  assert.equal(summary.totalSets, 3);
  assert.equal(summary.customers[0].orders[0].remainingSets, 3);
  assert.equal(summary.customers[0].orders[0].daysLate, 4);
});

test("each overdue order carries its customer PO and state", () => {
  const summary = summarizeOverdueSets([row({ customerPo: "PO-HC-0412", customerState: "Selangor" })], today);
  assert.equal(summary.customers[0].orders[0].customerPo, "PO-HC-0412");
  assert.equal(summary.customers[0].orders[0].customerState, "Selangor");
});

test("cancelled production orders are not owed", () => {
  const summary = summarizeOverdueSets(
    [
      row({ soId: "part", orderedSets: 8, cancelledSets: 3, dispatchedSets: 5 }),
      row({ soId: "all", orderedSets: 4, cancelledSets: 4, dispatchedSets: 0 }),
      row({ soId: "some", orderedSets: 2, cancelledSets: "1", dispatchedSets: 0 }),
    ],
    today,
  );
  assert.equal(summary.totalOrders, 1);
  assert.deepEqual(summary.customers[0].orders.map((order) => [order.soId, order.orderedSets, order.remainingSets]), [["some", 1, 1]]);
});

test("fully dispatched and over-dispatched orders are not overdue", () => {
  const summary = summarizeOverdueSets(
    [row({ soId: "full", dispatchedSets: 3 }), row({ soId: "over", orderedSets: 2, dispatchedSets: 4 })],
    today,
  );
  assert.equal(summary.totalOrders, 0);
  assert.equal(summary.totalSets, 0);
  assert.deepEqual(summary.customers, []);
});

test("an order due today is not overdue yet", () => {
  const summary = summarizeOverdueSets([row({ customerDeliveryDate: today })], today);
  assert.equal(summary.totalOrders, 0);
});

test("orders without a customer date are counted apart, not as overdue", () => {
  const summary = summarizeOverdueSets([row({ customerDeliveryDate: null }), row({ customerDeliveryDate: "" })], today);
  assert.equal(summary.ordersWithoutCustomerDate, 2);
  assert.equal(summary.totalSets, 0);
});

test("customers are grouped and sorted by most overdue sets", () => {
  const summary = summarizeOverdueSets(
    [
      row({ soId: "a1", customerId: "cust-a", orderedSets: 1, customerDeliveryDate: "2026-10-20" }),
      row({ soId: "b1", customerId: "cust-b", customerName: "Customer B", orderedSets: 4 }),
      row({ soId: "a2", customerId: "cust-a", orderedSets: 2, customerDeliveryDate: "2026-10-01" }),
    ],
    today,
  );
  assert.deepEqual(summary.customers.map((customer) => [customer.customerName, customer.overdueSets]), [["Customer B", 4], ["Customer A", 3]]);
  const customerA = summary.customers[1];
  assert.equal(customerA.oldestDueDate, "2026-10-01");
  assert.deepEqual(customerA.orders.map((order) => order.soId), ["a2", "a1"]);
  assert.equal(summary.totalOrders, 3);
});

test("bigint sums arriving as strings still add up", () => {
  const summary = summarizeOverdueSets([row({ orderedSets: "6", dispatchedSets: "1" })], today);
  assert.equal(summary.totalSets, 5);
});

test("today is the Malaysia date, not the UTC date", () => {
  assert.equal(todayInMalaysia(new Date("2026-11-04T17:30:00Z")), "2026-11-05");
});

test("dispatched sets come from DOs past Pending Dispatch, not cancelled, through production orders", () => {
  const source = readFileSync(new URL("../src/api/lib/customer-overdue-sets.ts", import.meta.url), "utf8");
  assert.match(source, /JOIN production_orders po ON po\.id = di\.production_order_id/);
  assert.match(source, /d\.status NOT IN \('DRAFT', 'CANCELLED'\)/);
  assert.doesNotMatch(source, /delivered_at/);
  assert.match(source, /so\.status NOT IN \('CANCELLED', 'DRAFT'\)/);
  assert.match(source, /WHERE po\.status = 'CANCELLED'/);
  assert.match(source, /po\.status IN \('COMPLETED', 'TRANSFERRED'\) THEN 0 ELSE 1/);
});

test("production is complete only when every live production order is finished", () => {
  const summary = summarizeOverdueSets(
    [
      row({ soId: "done", productionOrders: 2, unfinishedProductionOrders: 0 }),
      row({ soId: "busy", productionOrders: "3", unfinishedProductionOrders: "1" }),
      row({ soId: "none", productionOrders: 0, unfinishedProductionOrders: 0 }),
    ],
    today,
  );
  assert.deepEqual(
    summary.customers[0].orders.map((order) => [order.soId, order.isProductionComplete]),
    [["done", true], ["busy", false], ["none", false]],
  );
});

test("filtering by production state recounts each customer and drops empty ones", () => {
  const { customers } = summarizeOverdueSets(
    [
      row({ soId: "a-done", orderedSets: 5, customerDeliveryDate: "2026-10-01", productionOrders: 1, unfinishedProductionOrders: 0 }),
      row({ soId: "a-busy", orderedSets: 2, customerDeliveryDate: "2026-10-20", productionOrders: 1, unfinishedProductionOrders: 1 }),
      row({ soId: "b-busy", customerId: "cust-b", customerName: "Customer B", orderedSets: 4, productionOrders: 1, unfinishedProductionOrders: 1 }),
    ],
    today,
  );
  assert.equal(filterCustomersByProduction(customers, "all"), customers);
  const inProduction = filterCustomersByProduction(customers, "inProduction");
  assert.deepEqual(
    inProduction.map((customer) => [customer.customerName, customer.overdueSets, customer.oldestDueDate]),
    [["Customer B", 4, "2026-11-01"], ["Customer A", 2, "2026-10-20"]],
  );
  const complete = filterCustomersByProduction(customers, "productionComplete");
  assert.deepEqual(complete.map((customer) => [customer.customerName, customer.orders.map((order) => order.soId)]), [["Customer A", ["a-done"]]]);
  assert.equal(customers[0].overdueSets, 7);
});

// Owner 2026-11-12: "每个order 都show current stage".
test("each overdue order carries its current stages, in floor order on the row", async () => {
  const { orderStages } = await import("../src/pages/dashboards/ops-floor-lib.ts");
  const stages = [
    { stage: "DONE", sets: 1 },
    { stage: "PACKING", sets: 2 },
    { stage: "NOT_STARTED", sets: 1 },
    { stage: "FAB_CUT", sets: 3 },
    { stage: "UPHOLSTERY", sets: 0 },
  ];
  const summary = summarizeOverdueSets([row({ stages })], today);
  assert.deepEqual(summary.customers[0].orders[0].stages, stages);
  assert.deepEqual(summarizeOverdueSets([row({})], today).customers[0].orders[0].stages, []);
  assert.deepEqual(
    orderStages(stages).map((s) => `${s.label} ${s.sets}`),
    ["Not started 1", "Fabric Cutting 3", "Packing 2", "Production done 1"],
  );
  const src = readFileSync("src/api/lib/customer-overdue-sets.ts", "utf8");
  assert.match(src, /NOT EXISTS \(/, "only sets not on a dispatched DO");
  assert.match(readFileSync("src/pages/dashboards/CustomerOverdueSetsCard.tsx", "utf8"), /<StageSummary stages=\{order\.stages\} \/>/);
});

// HK-0180 (Violet, 2026-12-01): orders due in the next 7 days, grouped by date.
test("upcoming due: today through twenty days ahead (21-day window, owner 2026-12-03), grouped by date with order and set totals", () => {
  const summary = summarizeUpcomingDue(
    [
      row({ soId: "late", customerDeliveryDate: "2026-11-04" }),
      row({ soId: "today-b", customerName: "Customer B", customerDeliveryDate: today, orderedSets: 2 }),
      row({ soId: "today-a", customerDeliveryDate: today, orderedSets: 5, dispatchedSets: 1 }),
      row({ soId: "day20", customerDeliveryDate: "2026-11-25", orderedSets: 1 }),
      row({ soId: "day21", customerDeliveryDate: "2026-11-26" }),
      row({ soId: "gone", customerDeliveryDate: "2026-11-07", dispatchedSets: 3 }),
      row({ soId: "nodate", customerDeliveryDate: null }),
    ],
    today,
  );
  assert.deepEqual(
    summary.dates.map((d) => [d.date, d.totalOrders, d.totalSets, d.orders.map((o) => o.soId)]),
    [[today, 2, 6, ["today-a", "today-b"]], ["2026-11-25", 1, 1, ["day20"]]],
  );
  assert.equal(summary.totalOrders, 3);
  assert.equal(summary.totalSets, 7);
  assert.equal(summary.days, 21);
  assert.equal(summary.dates[0].orders[1].customerName, "Customer B");
});

test("upcoming due: the overdue list still ignores rows due today or later", () => {
  const rows = [row({ soId: "late" }), row({ soId: "soon", customerDeliveryDate: "2026-11-08" })];
  assert.deepEqual(summarizeOverdueSets(rows, today).customers[0].orders.map((o) => o.soId), ["late"]);
  assert.deepEqual(summarizeUpcomingDue(rows, today).dates.map((d) => d.date), ["2026-11-08"]);
});

test("upcoming due: the feed reads UPCOMING_DAYS past today and ships it on the Sales tab", () => {
  const lib = readFileSync("src/api/lib/customer-overdue-sets.ts", "utf8");
  assert.match(lib, /\.bind\(orgId, addDays\(todayYmd, UPCOMING_DAYS\)\)/);
  const route = readFileSync("src/api/routes/dashboard-prototype.ts", "utf8");
  assert.match(route, /upcomingDue: overdueSetsSec\.error \? null : summarizeUpcomingDue\(/);
  assert.match(route, /upcomingDue: customerScoped \? null : rawPayload\.sales\.upcomingDue/);
  assert.match(readFileSync("src/pages/dashboards/SalesOrdersView.tsx", "utf8"), /<UpcomingDueOrdersCard/);
});

test("owner 2026-12-03: production chip also filters upcoming due orders", async () => {
  const { filterUpcomingByProduction } = await import("../src/api/lib/customer-overdue-sets.ts");
  const up = summarizeUpcomingDue(
    [
      row({ soId: "done-a", customerDeliveryDate: "2026-11-05", orderedSets: 2, productionOrders: 2, unfinishedProductionOrders: 0 }),
      row({ soId: "wip-a", customerDeliveryDate: "2026-11-05", orderedSets: 3, productionOrders: 3, unfinishedProductionOrders: 1 }),
      row({ soId: "wip-b", customerDeliveryDate: "2026-11-06", orderedSets: 4, productionOrders: 4, unfinishedProductionOrders: 4 }),
    ],
    today,
  );
  assert.equal(filterUpcomingByProduction(up, "all"), up);
  const done = filterUpcomingByProduction(up, "productionComplete");
  assert.deepEqual(done.dates.map((d) => [d.date, d.orders.map((o) => o.soId), d.totalOrders, d.totalSets]), [["2026-11-05", ["done-a"], 1, 2]]);
  assert.equal(done.totalOrders, 1);
  assert.equal(done.totalSets, 2);
  const wip = filterUpcomingByProduction(up, "inProduction");
  assert.deepEqual(wip.dates.map((d) => [d.date, d.totalSets]), [["2026-11-05", 3], ["2026-11-06", 4]]);
  assert.equal(wip.totalOrders + done.totalOrders, up.totalOrders);
  assert.equal(wip.totalSets + done.totalSets, up.totalSets);
});

test("owner 2026-12-04: Bedframe / Sofa filter slices each order to that category", async () => {
  const { sliceOrderByCategory, filterUpcomingByProduction, filterCustomersByProduction } = await import("../src/api/lib/customer-overdue-sets.ts");
  const cat = (orderedSets, dispatchedSets, unfinished, stages = []) => ({ orderedSets, cancelledSets: 0, dispatchedSets, productionOrders: orderedSets, unfinishedProductionOrders: unfinished, stages });
  const rows = [
    row({ soId: "mixed", orderedSets: 5, dispatchedSets: 0, productionOrders: 5, unfinishedProductionOrders: 2,
      categories: { BEDFRAME: cat(2, 0, 0, [{ stage: "DONE", sets: 2 }]), SOFA: cat(3, 0, 2, [{ stage: "UPHOLSTERY", sets: 3 }]) } }),
    row({ soId: "bed-gone", orderedSets: 1, dispatchedSets: 0, categories: { BEDFRAME: cat(1, 1, 0) } }),
  ];
  const customers = summarizeOverdueSets(rows, today).customers;
  const mixed = customers[0].orders.find((o) => o.soId === "mixed");
  assert.deepEqual(Object.keys(mixed.byCategory).sort(), ["BEDFRAME", "SOFA"]);
  const sofa = sliceOrderByCategory(mixed, "SOFA");
  assert.equal(sofa.remainingSets, 3);
  assert.equal(sofa.isProductionComplete, false);
  assert.deepEqual(sofa.stages, [{ stage: "UPHOLSTERY", sets: 3 }]);
  assert.equal(sliceOrderByCategory(mixed, "all"), mixed);
  // bed-gone has its only bedframe dispatched: it drops out of the Bedframe view.
  const bed = filterCustomersByProduction(customers, "all", "BEDFRAME");
  assert.deepEqual(bed[0].orders.map((o) => [o.soId, o.remainingSets]), [["mixed", 2]]);
  assert.equal(bed[0].overdueSets, 2);
  // Category and production combine: Sofa + Production complete is empty here.
  assert.equal(filterCustomersByProduction(customers, "productionComplete", "SOFA").length, 0);
  assert.equal(filterCustomersByProduction(customers, "productionComplete", "BEDFRAME")[0].overdueSets, 2);
  const up = summarizeUpcomingDue(rows.map((r) => ({ ...r, customerDeliveryDate: today })), today);
  const upSofa = filterUpcomingByProduction(up, "all", "SOFA");
  assert.equal(upSofa.totalSets, 3);
  assert.equal(upSofa.totalOrders, 1);
});

test("the feed splits counts by category in one grouped query and the cache key moved", () => {
  const lib = readFileSync("src/api/lib/customer-overdue-sets.ts", "utf8");
  assert.match(lib, /soi\.item_category IN \('BEDFRAME', 'SOFA'\)/);
  assert.match(lib, /GROUP BY po\.sales_order_id, po\.item_category,/);
  assert.match(readFileSync("src/api/lib/dashboard-prototype-key.ts", "utf8"), /PROTOTYPE_FEED_V = "v17";/);
});

test("HK-0180 (Violet 2026-12-04): sofa / bedframe sets per date; sofa = 1 order = 1 set, bedframe = pieces", async () => {
  const { upcomingSetsByCategory, categorySetsLabel } = await import("../src/api/lib/customer-overdue-sets.ts");
  const cat = (orderedSets, dispatchedSets, unfinished) => ({ orderedSets, cancelledSets: 0, dispatchedSets, productionOrders: orderedSets, unfinishedProductionOrders: unfinished, stages: [] });
  const tomorrow = "2026-11-06";
  const up = summarizeUpcomingDue([
    // 4 sofa module lines + 2 bedframes, sofa still in production
    row({ soId: "mixed", customerDeliveryDate: today, orderedSets: 6, categories: { SOFA: cat(4, 0, 4), BEDFRAME: cat(2, 0, 0) } }),
    row({ soId: "sofa-only", customerDeliveryDate: today, orderedSets: 3, categories: { SOFA: cat(3, 0, 0) } }),
    // bedframe already dispatched: no bedframe left on this order
    row({ soId: "bed-gone", customerDeliveryDate: tomorrow, orderedSets: 2, dispatchedSets: 1, categories: { BEDFRAME: cat(1, 1, 0), SOFA: cat(1, 0, 1) } }),
    row({ soId: "beds", customerDeliveryDate: tomorrow, orderedSets: 5, categories: { BEDFRAME: cat(5, 0, 0) } }),
  ], today);
  const all = upcomingSetsByCategory(up);
  assert.deepEqual(all.byDate.get(today), { sofaSets: 2, bedframeSets: 2 });
  assert.deepEqual(all.byDate.get(tomorrow), { sofaSets: 1, bedframeSets: 5 });
  assert.deepEqual(all.total, { sofaSets: 3, bedframeSets: 7 });
  // Production chip applies per category, the same way the Sofa / Bedframe chips count.
  const done = upcomingSetsByCategory(up, "productionComplete");
  assert.deepEqual(done.total, { sofaSets: 1, bedframeSets: 7 });
  assert.equal(categorySetsLabel(all.total), "Sofa 3 · Bedframe 7");
  assert.equal(categorySetsLabel({ sofaSets: 0, bedframeSets: 4 }), "Bedframe 4");
  assert.equal(categorySetsLabel({ sofaSets: 0, bedframeSets: 0 }), null);
  assert.equal(categorySetsLabel(undefined), null);
});

test("Owner 2026-12-05: each week band header on Upcoming due orders shows its own totals", () => {
  const card = readFileSync("src/pages/dashboards/UpcomingDueOrdersCard.tsx", "utf8");
  // Band totals add up the dates in the band: orders, sets and the sofa / bedframe split.
  assert.match(card, /const band = weekBand\(group\.date, asOf\);/);
  assert.match(card, /t\.orders \+= group\.totalOrders;/);
  assert.match(card, /t\.sets \+= group\.totalSets;/);
  assert.match(card, /t\.category\.sofaSets \+= c\.sofaSets; t\.category\.bedframeSets \+= c\.bedframeSets;/);
  assert.match(card, /<BandHeader band=\{band\} totals=\{totalsByBand\.get\(band\)\}/);
});
