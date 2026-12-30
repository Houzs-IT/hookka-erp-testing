// The banner says nothing it did not measure: placeholders or a failed read are
// grey with no number, and unread waits are never "All systems normal".
import test from "node:test";
import assert from "node:assert/strict";
import { pageBanner } from "../src/lib/health-status.ts";

const WAITS = { day: "2026-12-30", waits: 4, opens: 400 };
const real = { p50: 100, p95: 300, cacheHitRatio: 0.9, _mock: false };
const rest = { waits: WAITS, fiveXX: 0, feErrCount: 0 };
const grey = { tone: "grey", label: "Not measured: there are no live figures right now", detail: "" };

test("placeholder or unreadable figures: grey, no verdict, no number", () => {
  assert.deepEqual(pageBanner({ ...real, _mock: true }, false, rest, false), grey);
  assert.deepEqual(pageBanner({ ...real, _mock: true }, false, { ...rest, fiveXX: 99 }, true), grey);
  assert.deepEqual(pageBanner(null, true, rest, false), grey);
  assert.equal(pageBanner(null, false, rest, false).tone, "loading");
});

test("waits not read: the other checks give the colour, never 'All systems normal'", () => {
  const green = pageBanner(real, false, { ...rest, waits: null }, false);
  assert.equal(green.tone, "green");
  assert.equal(green.label, "Waits were not measured; everything else is normal");
  const amber = pageBanner(real, false, { ...rest, waits: null, fiveXX: 2 }, false);
  assert.equal(amber.tone, "amber");
  assert.equal(amber.detail, "2 server errors · waits not measured");
  // Still on its way is not the same as not measured.
  assert.equal(pageBanner(real, false, { ...rest, waits: null }, true).tone, "loading");
});

test("everything read: as before", () => {
  const s = pageBanner(real, false, rest, false);
  assert.equal(s.tone, "green");
  assert.equal(s.label, "All systems normal");
  assert.equal(s.detail, "P50 100ms · P95 300ms · Cache 90% · No 5xx · 4 waits over 3 s in 400 page openings on 2026-12-30");
});
