// The banner is measured inside two 5-minute timer requests, and their own time
// counts in the figures it reads: every outside read must be on the wire at once.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles it on newer Node.
}
register("./tests/_alias-loader.mjs", pathToFileURL("./"));

const { measureHealthBanner } = await import(pathToFileURL(resolve("src/api/routes/admin-health.ts")).href);

const ENV = { ERP_METRICS: {}, CF_ACCOUNT_ID: "acc", AE_QUERY_TOKEN: "test", BREVO_API_KEY: "test" };

test("all reads start before any answers, and a failed cache read costs only the ratio", async () => {
  const real = globalThis.fetch;
  const open = [];
  globalThis.fetch = (url, init) =>
    new Promise((done) => open.push({ url: String(url), sql: String(init?.body ?? ""), done }));
  try {
    const result = measureHealthBanner(ENV, {}, async () => null); // the waits reads: health-waits-rule.test.mjs
    await new Promise((r) => setImmediate(r));
    // percentiles, sparkline, cache ratio, statuses, screen errors, one key probe, the last two hours, the hours with errors, the people with screen errors
    assert.equal(open.length, 9);
    // Both latency reads leave the timer jobs out; the counts of requests and errors do not.
    const jobs = "blob2 NOT LIKE '/api/internal/%'";
    assert.equal(open.filter((q) => q.sql.includes(jobs)).length, 2);
    for (const q of open) assert.equal(q.sql.includes(jobs), /SELECT double1/.test(q.sql), q.sql);
    for (const q of open) {
      if (q.sql.includes("cache.hit")) q.done(new Response("no", { status: 422 }));
      else if (q.sql.includes("double1 AS ms"))
        q.done(Response.json({ data: [
          ...Array.from({ length: 30 }, () => ({ ms: 50, path: "/api/worker/me" })),
          ...Array.from({ length: 10 }, () => ({ ms: 14000, path: "/api/internal/warm-lists" })),
        ] }));
      else if (q.sql.includes("SELECT double1")) q.done(Response.json({ data: [{ double1: 100 }] }));
      else q.done(Response.json({ data: [] }));
    }
    const m = await result;
    assert.equal(m.live, true);
    assert.equal(m.inputs.p95, 100);
    assert.equal(m.inputs.cacheHitRatio, 0);
    assert.deepEqual(m.inputs.keysRefused, []);
    // The last two hours are what people waited for: the five-minute jobs are left out.
    assert.equal(m.recent.requests, 30);
    assert.equal(m.recent.p95, 50);
  } finally {
    globalThis.fetch = real;
  }
});
