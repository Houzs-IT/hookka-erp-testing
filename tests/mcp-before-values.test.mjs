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
