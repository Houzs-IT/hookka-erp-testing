// ---------------------------------------------------------------------------
// mcp-before-values.test.mjs — every AI change shows the value BEFORE it
// (owner 2026-12-22: "补上"). An edit with no read-back showed "(not shown to
// you)", and the change could not be checked again before it ran.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const ch = await import("../src/api/lib/mcp-change.ts");
const catalog = JSON.parse(readFileSync("src/api/lib/mcp-write-catalog.json", "utf8")).routes;
const by = (m, p) => catalog.find((r) => r.method === m && r.path === p);

test("the most used edits now read their record first", () => {
  for (const [m, p, read] of [
    ["PUT", "/api/customer-products/:id", "/api/customer-products/:id"],
    ["PUT", "/api/attendance/:id/times", null],
    ["PUT", "/api/working-hour-entries/:id", "/api/working-hour-entries/:id"],
    ["PUT", "/api/leaves/:id", "/api/leaves/:id"],
    ["PUT", "/api/sales-leads/:id", "/api/sales-leads/:id"],
    ["PUT", "/api/departments/:id", "/api/departments"],
    ["PUT", "/api/sofa-combos/:id", "/api/sofa-combos"],
    ["PUT", "/api/accounting/coa", "/api/accounting/coa"],
    ["PUT", "/api/lorries", "/api/lorries"],
  ]) {
    const r = by(m, p);
    assert.ok(r?.beforePath, `${m} ${p} has a read-back`);
    if (read) assert.equal(r.beforePath, read, p);
  }
});

test("a record named in the body is picked from the list by that field; anything else picks nothing", () => {
  assert.equal(ch.fillPick("{code}", {}, { code: "310-0010" }), "310-0010");
  assert.equal(ch.fillPick(":id", { id: "x1" }, {}), "x1");
  assert.equal(ch.fillPick("{code}", {}, { code: { a: 1 } }), "\u0000", "not plain text: matches no row");
  assert.equal(ch.fillPick("{code}", {}, {}), "\u0000");
});

test("each new read is gated like its list, and never returns punch photos", () => {
  const src = (f) => readFileSync(f, "utf8");
  const tail = (f) => src(f).slice(src(f).lastIndexOf('app.get("/:id"'));
  assert.match(tail("src/api/routes/customer-products.ts"), /requirePermission\(c, "customer-products", "read"\)/);
  assert.match(tail("src/api/routes/attendance.ts"), /requirePermission\(c, "attendance", "read"\)/);
  assert.doesNotMatch(tail("src/api/routes/attendance.ts"), /Photo/);
  assert.match(tail("src/api/routes/attendance.ts"), /AND orgId = \?/);
  assert.match(tail("src/api/routes/leaves.ts"), /requirePermission\(c, "leaves", "read"\)[\s\S]*AND orgId = \?/);
  assert.match(tail("src/api/routes/sales-leads.ts"), /requirePermission\(c, "customers", "read"\)[\s\S]*AND org_id = \?/);
  assert.match(tail("src/api/routes/working-hour-entries.ts"), /requirePermission\(c, "attendance", "read"\)/);
});

test("a sales lead edit keeps every field it does not send (it used to clear them)", () => {
  const s = readFileSync("src/api/routes/sales-leads.ts", "utf8");
  const put = s.slice(s.indexOf('app.put("/:id", async'), s.indexOf('app.put("/:id/stage"'));
  assert.match(put, /SELECT \* FROM sales_leads WHERE id = \? AND org_id = \?/);
  assert.match(put, /\.\.\.Object\.fromEntries\(Object\.entries\(sent\)\.filter\(\(\[, v\]\) => v !== undefined\)\)/);
});

test("a sofa combo's size groups can be regrouped: one value replaced whole, not a deleted line", () => {
  const r = ch.matchRoute("PUT", "/api/sofa-combos/scr-1").route;
  assert.deepEqual(r.valueLists, ["componentSizes"]);
  assert.match(ch.childDropError({ componentSizes: [["2A(LHF)", "2A(RHF)", "L(LHF)", "L(RHF)"]] }, { componentSizes: [["2A(LHF)", "2A(RHF)"], ["L(LHF)", "L(RHF)"]] }) ?? "", /would drop/, "the plain check alone still flags it");
  const src = readFileSync("src/api/lib/mcp-change.ts", "utf8");
  assert.match(src, /if \(valueLists\.has\(f\.get\)\) continue;/, "skipped when the change runs");
  assert.match(src, /\.\.\.\(route\.valueLists \?\? \[\]\)/, "and when it is proposed");
});

test("other lists that are one value: a worker's departments, an announcement's audience, a meeting's people, a packing list's DOs", () => {
  for (const [m, p, k] of [["PUT", "/api/workers/w1", "departmentCodes"], ["PATCH", "/api/announcements/a1", "targetWorkerIds"], ["PATCH", "/api/meetings/meetings/m1", "attendees"], ["PUT", "/api/packing-lists/pl1", "doIds"]]) {
    assert.ok(ch.matchRoute(m, p).route.valueLists?.includes(k), `${p} ${k}`);
  }
});

test("the last edits read their record first: fixed assets, CRM contacts, valuation, KPI rules / ratings / assignees, organisations, board notes, unit factors", () => {
  for (const [m, p, read] of [
    ["PUT", "/api/accounting/fixed-assets/fa1", "/api/accounting/fixed-assets"],
    ["PUT", "/api/customer-crm/contacts/c1", "/api/customer-crm/contacts/:id"],
    ["PUT", "/api/dashboard/finance/valuation", "/api/dashboard/finance/valuation"],
    ["PUT", "/api/kpi/rules/k1", "/api/kpi/rules/:kpiKey"],
    ["PUT", "/api/kpi/rating/k1", "/api/kpi/rating/:kpiKey?userId={userId}&period={period}"],
    ["PUT", "/api/kpi/kpi/k1/assignees", "/api/kpi/kpi/:kpiKey/assignees"],
    ["PUT", "/api/organisations", "/api/organisations"],
    ["PUT", "/api/reports/board/notes", "/api/reports/board/notes?month={month}"],
    ["PUT", "/api/stock-count/uom-factor", "/api/stock-count/uom-factor?code={code}"],
  ]) assert.equal(ch.matchRoute(m, p).route.beforePath, read, p);
  assert.equal(ch.fillPick("/api/kpi/rating/:kpiKey?userId={userId}&period={period}", { kpiKey: "k1" }, { userId: "u1", period: "2026-12" }), "/api/kpi/rating/k1?userId=u1&period=2026-12");
  assert.deepEqual(ch.matchRoute("PUT", "/api/kpi/kpi/k1/assignees").route.valueLists, ["assignees"], "taking a person off a KPI is listed, not refused");
  // each read exists in the ERP
  const has = (f, re) => assert.match(readFileSync(f, "utf8"), re, f);
  has("src/api/routes/customer-crm.ts", /app\.get\("\/contacts\/:id"/);
  has("src/api/routes/dashboard-finance.ts", /app\.get\("\/valuation"/);
  has("src/api/routes/kpi.ts", /app\.get\("\/rating\/:kpiKey"/);
  has("src/api/routes/kpi.ts", /app\.get\("\/rules\/:kpiKey"/);
  has("src/api/routes/kpi.ts", /app\.get\("\/kpi\/:kpiKey\/assignees"/);
  has("src/api/routes/reports.ts", /app\.get\("\/board\/notes"/);
  has("src/api/routes/stock-count.ts", /app\.get\("\/uom-factor"/);
});

test("a setting with no id in its path is read too (valuation, board notes by month): no more '(not shown to you)'", async () => {
  const reads = [];
  const deps = { read: async (p, q) => { reads.push([p, q]); return { status: 200, body: { success: true, data: { month: "2026-11", text: "old note" } } }; } };
  const r = await ch.readFields(deps, { resource: "reports", id: "", number: "", readPath: "/api/reports/board/notes?month=2026-11", fields: [{ label: "text", get: "text", intended: "new", before: undefined }] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.values, ["old note"]);
  assert.deepEqual(reads, [["/api/reports/board/notes", { month: "2026-11" }]]);
  const src = readFileSync("src/api/lib/mcp-change.ts", "utf8");
  assert.doesNotMatch(src, /!d\.readPath \|\| !d\.id/, "the check before an approved change runs reads it too");
});

test("a setting whose read fails is still offered, without its before value (never refused for that alone)", async () => {
  const r = await ch.readFields({ read: async () => ({ status: 500, body: {} }) }, { resource: "x", id: "", number: "", readPath: "/api/x", fields: [{ label: "a", get: "a", intended: 1, before: undefined }] });
  assert.deepEqual(r, { ok: true, values: [undefined] });
  const rec = await ch.readFields({ read: async () => ({ status: 404, body: {} }) }, { resource: "x", id: "r1", number: "", readPath: "/api/x/r1", fields: [{ label: "a", get: "a", intended: 1, before: undefined }] });
  assert.equal(rec.ok, false, "a record that cannot be read is still refused");
});

test("the stock-take read takes ?ym, so a month's before value is that month's, not another's", () => {
  const src = readFileSync("src/api/routes/accounting.ts", "utf8");
  assert.match(src, /WHERE org_id = \?\$\{ym \? " AND ym = \?" : ""\}/);
});

test("a month's stock-take value: only the group sent is listed, matched by group, the others are not shown removed", async () => {
  const { listChanges } = await import("../src/api/lib/mcp-list-diff.ts");
  const before = [{ itemGroup: "B.ACCE", ym: "2026-11", valueSen: 273000 }, { itemGroup: "PACKING", ym: "2026-11", valueSen: 235452 }];
  const out = listChanges("rows", before, [{ itemGroup: "PACKING", valueSen: 235453 }], "itemGroup");
  assert.deepEqual(out, [{ field: "rows › PACKING › valueSen", key: "valueSen", before: 235452, after: 235453 }]);
  assert.deepEqual(listChanges("rows", before, [{ itemGroup: "FOAM", valueSen: 1 }], "itemGroup").map((c) => c.before), ["(none)"]);
  const r = ch.matchRoute("PUT", "/api/accounting/stock-take").route;
  assert.equal(r.beforeFields.ym, "data[ym={ym}].ym");
});
