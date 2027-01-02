// ---------------------------------------------------------------------------
// ai-approval-readable.test.mjs — owner 2026-12-22: "乱码？" on the approvals list:
// "(not shown to you) → cust-1 +146". A new record has no old value, so say the
// field and the new value; show customer names, not ids; lead with money / date.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const v = await import("../src/lib/ai-approval-view.ts");

test("no old value is not struck through, and the headline is money or a date before an id", () => {
  assert.equal(v.hasBefore("(not shown to you)"), false);
  assert.equal(v.hasBefore("RM 425.00"), true);
  const pairs = [
    { field: "customerId", after: "cust-f6c80b96" },
    { field: "productId", after: "prod-12ab" },
    { field: "basePriceSen", after: "RM 1,170.00" },
  ];
  assert.equal(v.headlinePair(pairs).after, "RM 1,170.00");
  assert.equal(v.headlinePair([{ field: "customerId", after: "cust-1" }, { field: "name", after: "Carress" }]).after, "Carress");
  assert.equal(v.headlinePair([]), undefined);
});

test("the list names customers and the screens use the helpers", () => {
  const read = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
  assert.match(read("api/routes/mcp-admin.ts"), /await nameCustomers\(c, out\);\n  await nameProducts\(c, out\);/);
  for (const f of ["pages/settings/AiConnectorApprovals.tsx", "pages/m/screens/AiApprovalsScreen.tsx"]) {
    assert.match(read(f), /headlinePair\(/);
    // The phone draws each change in its own component.
    assert.match(read(f.includes("/m/") ? "pages/m/components/PhoneChange.tsx" : f), /hasBefore\(/);
  }
});

test("a big approval is not cut off at 30s, and a bulk sends one change per request (owner 2026-12-22)", async () => {
  const src = readFileSync(new URL("../src/lib/api-client.ts", import.meta.url), "utf8");
  const re = new RegExp(src.match(/export const NO_TIMEOUT_PATH = \/(.+)\/;/)[1]);
  for (const p of ["/api/mcp-admin/me/approvals/bulk", "/api/mcp-admin/me/approvals/mcpa_1/approve", "/api/mcp-admin/me/delegated/mcpa_1/approve"]) assert.ok(re.test(p), p);
  assert.ok(!re.test("/api/mcp-admin/me/approvals"));
  const hook = readFileSync(new URL("../src/pages/settings/useAiApprovals.ts", import.meta.url), "utf8");
  assert.match(hook, /runInOrder\(ordered/);
  assert.match(hook, /window\.setInterval\(\(\) => void load\(\), 30_000\)/);
});

test("seat-height prices read as prices, never as code; the save mode is not shown", async () => {
  const v = await import("../src/lib/ai-approval-view.ts");
  const j = '[{"height":"24","priceSen":105000,"tier":"PRICE_2"},{"height":"28","priceSen":110000,"tier":"PRICE_2"},{"height":"30","priceSen":115000,"tier":"PRICE_2"}]';
  assert.equal(v.niceValue(j), '24" RM 1,050.00, 28" RM 1,100.00, 30" RM 1,150.00 (price 2)');
  assert.equal(v.niceValue(j, true), '24" RM 1,050.00, 28" RM 1,100.00 +1 (price 2)');
  assert.match(v.niceValue('[{"height":"24","priceSen":100,"tier":"PRICE_1"},{"height":"24","priceSen":200,"tier":"PRICE_2"}]'), /RM 1\.00 \(price 1\), 24" RM 2\.00 \(price 2\)/);
  assert.equal(v.niceValue("2026-12-22"), "2026-12-22");
  assert.equal(v.niceValue('[{"a":1},{"a":2}]', true), "2 entries");
  assert.equal(v.niceValue('[{"a":1}]'), '[{"a":1}]', "opened: nothing is hidden");
  assert.deepEqual(v.shownPairs([{ field: "seatHeightPricesMode" }, { field: "notes" }]), [{ field: "notes" }]);
  assert.deepEqual(v.moduleCounts([{ module: "" }, { module: "a" }]), [{ module: "a", n: 1 }], "no second All");
});

test("a stopped bulk is called stopped for the Super Admin too, not refused; titles skip the HIGH-RISK note", async () => {
  const o = await import("../src/api/lib/mcp-approval-oversight.ts");
  const row = (id, extra) => ({ id, user_id: "u2", summary: "HIGH-RISK bulk change — after your yes\nBulk change: 改价 in customer-products (2 rows).\n- x", payload_json: "{}", awaiting_since: "2026-12-22T01:00:00.000Z", expires_at: "2026-12-22T02:00:00.000Z", used_at: "2026-12-22T01:05:00.000Z", cancelled_at: null, result_status: null, result_note: null, ...extra });
  const open = JSON.stringify({ title: "t", module: "products", tier: "high", bulkRows: [{}, {}], requests: [], docs: [] });
  const db = { prepare: (q) => { const st = { bind: () => st, run: async () => ({}), first: async () => null, all: async () => ({ results: /FROM mcp_pending_actions/.test(q) ? [row("a", { payload_json: open }), row("b", { result_status: 200 })] : /mcp_bulk_row_results/.test(q) ? [{ id: "a", row_no: 1, record: "x", total: 2, started_at: "2026-12-22T01:05:01.000Z", done_at: "2026-12-22T01:05:02.000Z", row_json: JSON.stringify({ row: 1, record: "x", ok: true, status: 200, text: "" }) }] : [] }) }; return st; } };
  const at = async (now) => (await o.everyoneApprovals({ db, nameOf: async () => "Lim", now: () => Date.parse(now) }, { userId: "u1", role: "SUPER_ADMIN", viaAiToken: false })).rows;
  const late = await at("2026-12-22T01:30:00Z");
  assert.deepEqual([late[0].state, late[0].bulkRows, late[0].rowsDone], ["interrupted", 2, 1]);
  assert.equal((await at("2026-12-22T01:06:00Z"))[0].state, "running");
  assert.equal(late[1].title, "Bulk change: 改价 in customer-products (2 rows).");
  assert.equal(late[1].module, "customer-products");
});

test("a sofa combo's price per seat height reads as prices, and only on a price field", async () => {
  const v = await import("../src/lib/ai-approval-view.ts");
  const j = '{"24":210000,"26":220000,"28":220000}';
  assert.equal(v.niceValue(j, false, "pricesByHeight"), '24" RM 2,100.00, 26" RM 2,200.00, 28" RM 2,200.00');
  assert.equal(v.niceValue(j, true, "pricesByHeight"), '24" RM 2,100.00, 26" RM 2,200.00 +1');
  assert.equal(v.niceValue(j, false, "minutesByHeight"), j, "not a price: shown as it is");
});

test("while a decision runs the page says so, and a second click is not sent", () => {
  const hook = readFileSync("src/pages/settings/useAiApprovals.ts", "utf8");
  assert.match(hook, /if \(inFlight\.current\) return "Still working on the last one\.";/);
  assert.match(hook, /setWorking\(`\$\{what === "approve" \? "Approving" : "Rejecting"\} \$\{n\} of \$\{ids\.length\}/);
  for (const f of ["src/pages/settings/AiConnectorApprovals.tsx", "src/pages/m/screens/AiApprovalsScreen.tsx"]) assert.match(readFileSync(f, "utf8"), /role="status" aria-live="polite"/, f);
  assert.match(readFileSync("src/pages/settings/AiConnectorApprovals.tsx", "utf8"), /\{mine \? "Approving…" : "Approve"\}/);
});

test("field names read as words, never as code", async () => {
  const v = await import("../src/lib/ai-approval-view.ts");
  assert.equal(v.niceField("basePriceSen"), "unit price");
  assert.equal(v.niceField("effectiveFrom"), "starts from");
  assert.equal(v.niceField("someOtherFieldSen"), "some other field");
  assert.match(readFileSync("src/pages/settings/AiConnectorBulkPreview.tsx", "utf8"), /\{niceField\(p\.field\)\}/);
});

test("a failed change says why, a card completed since says so, and saved ones count under their module", async () => {
  const o = await import("../src/api/lib/mcp-approval-oversight.ts");
  const jc = (id, card, status, note) => ({ id, user_id: "u1", summary: "HIGH-RISK change\nMark the Upholstery job card of ZZ-1 as completed on 26 Dec 2026, done by ZZ.", payload_json: status === 200 ? "{}" : JSON.stringify({ name: "propose_job_card_complete", module: "production-orders", tier: "high", requests: [{ method: "PATCH", path: "/x", body: { jobCardId: card } }] }), awaiting_since: "2026-12-26T12:58:00Z", expires_at: "2026-12-26T13:58:00Z", used_at: "2026-12-26T12:59:00Z", cancelled_at: null, result_status: status, result_note: note });
  const rows = [jc("a", "jc-1", 409, "Not done — Back Cushion (Foam Bonding) must be completed first."), jc("b", "jc-2", 409, "Not done — still open."), jc("c", "", 200, "Done")];
  const db = { prepare: (sql) => { let args = []; const st = { bind: (...a) => ((args = a), st), run: async () => ({}), first: async () => null, all: async () => ({ results: sql.includes("FROM mcp_pending_actions") ? rows : sql.includes("FROM job_cards") ? args.filter((x) => x === "jc-1").map((id) => ({ id })) : [] }) }; return st; }, batch: async () => [] };
  const res = await o.everyoneApprovals({ db, nameOf: async () => "ZZ", now: () => Date.parse("2026-12-27T10:00:00Z") }, { userId: "u1", role: "SUPER_ADMIN", viaAiToken: false });
  assert.deepEqual(res.rows.map((r) => [r.state, r.module, !!r.doneSince]), [["failed", "production-orders", true], ["failed", "production-orders", false], ["approved", "production-orders", false]]);
  assert.match(res.rows[0].result, /Foam Bonding\) must be completed first/);
  assert.equal(res.rows[2].result, "");
});

test("phone: stored days read as 2 Jan 2027, and a code with a date in it stays as it is", () => {
  assert.equal(v.plainDates("2027-01-08"), "8 Jan 2027");
  assert.equal(v.plainDates("2027-01-08 2027-01-09"), "8 Jan 2027 9 Jan 2027");
  assert.equal(v.plainDates("Deliver 2027-01-15, ref PO-2027-01-02"), "Deliver 15 Jan 2027, ref PO-2027-01-02");
  assert.equal(v.dayOf("2027-01-02T17:00:00.000Z"), "3 Jan 2027");
  assert.equal(v.sentenceCase(v.niceField("customerDeliveryDate")), "Customer delivery date");
});
