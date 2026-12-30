// ---------------------------------------------------------------------------
// complete-partial-scans.test.mjs — owner 2026-12-26: 「以前旧卡 scan 到一半了，
// 你帮我全部 mark complete 掉」. The repair borrows the scan's own day, runs
// the scan's own cascade, invents nothing, and is dry-run by default.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch { /* Node 22.6+ strips types natively */ }

const { mytYmdOf } = await import("../src/api/lib/complete-partial-scans.ts");

test("the borrowed day is the Malaysia calendar day of the scan", () => {
  assert.equal(mytYmdOf("2026-12-24T18:30:00.000Z"), "2026-12-25"); // 02:30 MYT next day
  assert.equal(mytYmdOf("2026-12-24T11:28:50.220Z"), "2026-12-24"); // 19:28 MYT same day
});

test("the repair uses the scan's own machinery, dated by the scan", () => {
  const lib = readFileSync(new URL("../src/api/lib/complete-partial-scans.ts", import.meta.url), "utf8");
  assert.ok(lib.includes("nowIso: r.firstScanAt"), "completion instant is the scan's");
  assert.ok(lib.includes("today: mytYmdOf(r.firstScanAt)"), "completion date is the scan's day");
  assert.ok(lib.includes("await finishScannedCard("), "repair finishes the card as a real scan does");
  const finish = readFileSync(new URL("../src/api/lib/finish-scanned-card.ts", import.meta.url), "utf8");
  for (const must of ["rollupScannedCard", "applyWipInventoryChange", "postJobCardLabor", "consumeRmForScannedJc", "recordScanEvents"]) {
    assert.ok(finish.includes(`await ${must}(`), `a scan runs ${must}`);
  }
  assert.ok(lib.includes('"no scanned piece"'), "a card nobody scanned is skipped, never invented");
  assert.ok(lib.includes('"order on hold"') && lib.includes('"order cancelled"'), "held/cancelled orders skipped");
});

test("the endpoint is CRON_SECRET-gated and dry-run by default; the workflow is dispatch-only", () => {
  const w = readFileSync(new URL("../src/api/worker.ts", import.meta.url), "utf8");
  const i = w.indexOf('"/api/internal/complete-partial-scans"');
  assert.ok(i > 0, "route exists");
  const body = w.slice(i, i + 1200);
  assert.ok(body.includes("x-cron-secret"), "secret header checked");
  assert.ok(body.includes('?.apply === true'), "apply must be explicit");
  const yml = readFileSync(new URL("../.github/workflows/complete-partial-scans.yml", import.meta.url), "utf8");
  assert.ok(yml.includes("workflow_dispatch"), "dispatchable");
  assert.ok(!/\n\s*schedule:/.test(yml), "NEVER on a schedule — one-time repair");
  assert.ok(yml.includes("log-safe-body.jq"), "public log goes through the one canonical counts-only filter");
});

test("the selection SQL actually runs against the schema (hold lives on sales_orders)", async () => {
  const { openWorkOrderDb } = await import("./_work-order-db.mjs");
  const { listPartialScans } = await import("../src/api/lib/complete-partial-scans.ts");
  const rows = await listPartialScans(openWorkOrderDb()); // throws on a wrong column
  assert.ok(Array.isArray(rows));
});

test("the dry-run list has an admin read gated like its module; write stays CRON-gated", () => {
  const po = readFileSync(new URL("../src/api/routes/production-orders.ts", import.meta.url), "utf8");
  const i = po.indexOf('app.get("/partial-scans"');
  assert.ok(i > 0, "admin reader exists");
  assert.ok(po.slice(i, i + 400).includes('requirePermission(c, "production-orders", "read")'), "gated by the module's own registered resource");
});
