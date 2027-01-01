// The verdict says nothing it did not measure: unread waits are never "All systems normal".
import test from "node:test";
import assert from "node:assert/strict";
import { computeHealthStatus } from "../src/lib/health-status.ts";

const WAITS = { day: "2026-12-30", waits: 4, opens: 400 };
const real = { p50: 100, p95: 300, cacheHitRatio: 0.9, waits: WAITS, fiveXX: 0, feErrCount: 0 };

test("waits not read: the other checks give the colour, never 'All systems normal'", () => {
  const green = computeHealthStatus({ ...real, waits: null });
  assert.equal(green.tone, "green");
  assert.equal(green.label, "Waits were not measured; everything else is normal");
  const amber = computeHealthStatus({ ...real, waits: null, fiveXX: 2 });
  assert.equal(amber.tone, "amber");
  assert.equal(amber.detail, "2 server errors · waits not measured");
});

test("everything read: as before", () => {
  const s = computeHealthStatus(real);
  assert.equal(s.tone, "green");
  assert.equal(s.label, "All systems normal");
  assert.equal(s.detail, "P50 100ms · P95 300ms · Cache 90% · No 5xx · 4 waits over 3 s in 400 page openings on 2026-12-30");
});
