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
  assert.match(read("api/routes/mcp-admin.ts"), /await nameCustomers\(c, data\);/);
  for (const f of ["pages/settings/AiConnectorApprovals.tsx", "pages/m/screens/AiApprovalsScreen.tsx"]) {
    assert.match(read(f), /headlinePair\(/);
    assert.match(read(f), /hasBefore\(/);
  }
});

test("a big approval is not cut off at 30s, and a bulk sends one change per request (owner 2026-12-22)", async () => {
  const src = readFileSync(new URL("../src/lib/api-client.ts", import.meta.url), "utf8");
  const re = new RegExp(src.match(/export const NO_TIMEOUT_PATH = \/(.+)\/;/)[1]);
  for (const p of ["/api/mcp-admin/me/approvals/bulk", "/api/mcp-admin/me/approvals/mcpa_1/approve", "/api/mcp-admin/me/delegated/mcpa_1/approve"]) assert.ok(re.test(p), p);
  assert.ok(!re.test("/api/mcp-admin/me/approvals"));
  const hook = readFileSync(new URL("../src/pages/settings/useAiApprovals.ts", import.meta.url), "utf8");
  assert.match(hook, /for \(const part of batches\(ids, 1\)\)/);
  assert.match(hook, /window\.setInterval\(\(\) => void load\(\), 30_000\)/);
});
