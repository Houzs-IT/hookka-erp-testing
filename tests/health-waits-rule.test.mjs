// The banner raises waiting only for what people felt: waits over 3 s, at least 20 in the day AND more than 5% of the
// pages opened. Not a count of requests over 200 ms, which grows with traffic.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles it on newer Node.
}
register("./tests/_alias-loader.mjs", pathToFileURL("./"));

const { computeHealthStatus } = await import(pathToFileURL(resolve("src/lib/health-status.ts")).href);
const { buildHealthReport } = await import(pathToFileURL(resolve("src/api/lib/health-hub.ts")).href);
const { measureBannerWaits, measureHealthBanner } = await import(pathToFileURL(resolve("src/api/routes/admin-health.ts")).href);

const DAY = "2026-12-30";
const calm = { p50: 100, p95: 300, cacheHitRatio: 0.9, fiveXX: 0, feErrCount: 0 };
const said = (waits, opens) => computeHealthStatus({ ...calm, waits: { day: DAY, waits, opens } });

test("20 waits and more than 1 opening in 20, both", () => {
  assert.equal(said(19, 100).tone, "green", "19 waits are too few, whatever their share");
  assert.equal(said(20, 400).tone, "green", "exactly 5% is not more than 5%");
  assert.equal(said(20, 399).tone, "amber");
  const today = said(81, 1240);
  assert.equal(today.tone, "amber");
  assert.equal(today.detail, "81 waits over 3 s in 1240 page openings on 2026-12-30");
});

test("requests over 200 ms raise nothing by themselves", () => {
  const s = computeHealthStatus({ ...calm, longTaskCount: 12_000, waits: { day: DAY, waits: 0, opens: 1240 } });
  assert.equal(s.tone, "green");
  assert.match(s.detail, /0 waits over 3 s in 1240 page openings on 2026-12-30/);
});

test("no openings, a failed reading or a longer view: no issue, and it says so", () => {
  for (const waits of [null, { day: DAY, waits: 0, opens: 0 }, { day: DAY, waits: 50, opens: 0 }]) {
    const green = computeHealthStatus({ ...calm, waits });
    assert.equal(green.tone, "green");
    assert.match(green.detail, /waits not measured/);
    const amber = computeHealthStatus({ ...calm, waits, fiveXX: 2 });
    assert.equal(amber.detail, "2 server errors · waits not measured");
    assert.equal(amber.tone, "amber", "not measured is not counted as an issue");
  }
});

test("the 7-day view and longer pass no waits", () => {
  const page = readFileSync("src/pages/admin/health.tsx", "utf8");
  assert.match(page, /waits: range === "24h" \? \(waitsResp\?\.data \?\? null\) : null,/);
  assert.match(page, /\/api\/admin\/health\/banner-waits`/);
});

/** Analytics Engine answering the two "When is it slow" reads: 81 one-minute waits, 1,240 openings. */
async function withMeasurements(slowReadFails, run) {
  const real = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const sql = String(init?.body ?? "");
    const slowRead = sql.includes("'fe_stuck' OR") || sql.includes("blob3 = 'nav'");
    if (slowRead && slowReadFails) return new Response("no", { status: 500 });
    if (sql.includes("'fe_stuck' OR"))
      return Response.json({ data: Array.from({ length: 81 }, (_, i) => ({
        bucket: `2026-12-30 0${2 + Math.floor(i / 30)}:${String((i % 30) * 2).padStart(2, "0")}:00`,
        kind: "fe_api", route: "/sales", who: "a", endpoint: "/api/sales-orders", n: 1, worst: 4000,
      })) });
    if (sql.includes("blob3 = 'nav'")) return Response.json({ data: [{ bucket: "2026-12-30 02:00:00", route: "/sales", n: 1240 }] });
    return Response.json({ data: sql.includes("SELECT double1") ? [{ double1: 100 }] : [] });
  };
  try {
    return await run();
  } finally {
    globalThis.fetch = real;
  }
}
const ENV = { ERP_METRICS: {}, CF_ACCOUNT_ID: "acc", AE_QUERY_TOKEN: "test" };

test("the email's banner is judged by the same waits the page asks for", async () => {
  await withMeasurements(false, async () => {
    const m = await measureHealthBanner(ENV, {});
    const page = await measureBannerWaits(ENV, {});
    assert.deepEqual(m.inputs.waits, page);
    assert.equal(page.waits, 81);
    assert.equal(page.opens, 1240);
    assert.deepEqual(computeHealthStatus({ ...m.inputs, waits: page }), m.status);
    assert.equal(m.status.tone, "amber");
    assert.ok(m.status.detail.includes(`on ${page.day}`));
  });
});

test("the waits reads are on the wire with the banner's other reads", async () => {
  const real = globalThis.fetch;
  const open = [];
  globalThis.fetch = (_url, init) => new Promise((done) => open.push({ sql: String(init?.body ?? ""), done }));
  try {
    const result = measureHealthBanner(ENV, {});
    await new Promise((r) => setImmediate(r));
    // percentiles, sparkline, cache ratio, statuses, screen errors, the last two hours, the hours with errors, the day's waits and its openings
    assert.equal(open.length, 9);
    for (const q of open) q.done(Response.json({ data: [] }));
    assert.equal((await result).live, true);
  } finally {
    globalThis.fetch = real;
  }
});

test("a failed waits reading does not stop the banner", async () => {
  await withMeasurements(true, async () => {
    const m = await measureHealthBanner(ENV, {});
    assert.equal(m.live, true);
    assert.equal(m.inputs.waits, null);
    assert.match(m.status.detail, /waits not measured/);
  });
  const thrown = await measureHealthBanner(ENV, {}, () => Promise.reject(new Error("timed out")));
  assert.notEqual(thrown.reason, "timed out");
});

test("the IT Hub does not call the day over while people are still waiting", () => {
  const banner = {
    live: true,
    inputs: { ...calm, p95: 4000, fiveXX: 200, waits: { day: DAY, waits: 66, opens: 290 } },
    status: { tone: "red", detail: "detail" },
    recent: { requests: 400, p95: 230, lastErrorAt: null, errorHours: 1, fewErrors: 0 },
  };
  const part = (key, opens, waits) => ({ key, label: key, fromMin: 0, hours: "", opens, waits, pages: waits ? [{ name: "Sales Orders", waits, worstMs: 9000, opens, requests: [] }] : [] });
  const check = (eveningWaits) =>
    buildHealthReport(
      { db: { ok: true, latency_ms: 1 }, banner, endpoints: null, slowTimes: { day: DAY, parts: [part("Afternoon", 200, 46), part("Evening", 90, eveningWaits)] }, problems: [] },
      `${DAY}T12:00:00.000Z`,
    ).checks.find((c) => c.key === "speed_errors");
  assert.equal(check(1).value, "Over");
  assert.equal(check(20).value, "Red");
  assert.match(check(20).summary, /66 waits over 3 s in 290 openings on 2026-12-30/);
});
