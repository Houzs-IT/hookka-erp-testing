// The speed figures on System Health are about what people waited for: timer
// jobs are left out of the latency reads, server errors still count them, and a
// refused condition gives the unfiltered figures, never the made-up ones.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles it on newer Node.
}
register("./tests/_alias-loader.mjs", pathToFileURL("./"));

const { default: adminHealthApp } = await import(pathToFileURL(resolve("src/api/routes/admin-health.ts")).href);

const ENV = { ERP_METRICS: {}, CF_ACCOUNT_ID: "acc", AE_QUERY_TOKEN: "test" };
const JOBS = "blob2 NOT LIKE '/api/internal/%'";
const hour = () => new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000).toISOString();

/** One GET with a fake Analytics Engine: a person at 100 ms, a timer job at 4000 ms that failed. */
async function get(path, { refuses = false } = {}) {
  const real = { fetch: globalThis.fetch, warn: console.warn };
  const asked = [];
  console.warn = () => {};
  globalThis.fetch = async (_url, init) => {
    const sql = String(init.body);
    asked.push(sql);
    if (refuses && sql.includes(JOBS)) return new Response("Input was invalid", { status: 422 });
    const all = !sql.includes(JOBS);
    if (/blob3 LIKE '5%'/.test(sql)) return Response.json({ data: [{ bucket: hour(), n: 1 }] });
    if (/double1 AS dur|SELECT double1 FROM/.test(sql))
      return Response.json({ data: [
        { bucket: hour(), dur: 100, double1: 100 },
        ...(all ? [{ bucket: hour(), dur: 4000, double1: 4000 }] : []),
      ] });
    return Response.json({ data: [] });
  };
  try {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("userRole", "SUPER_ADMIN");
      await next();
    });
    app.route("/", adminHealthApp);
    const res = await app.request(path, undefined, ENV);
    return { data: (await res.json()).data, asked };
  } finally {
    globalThis.fetch = real.fetch;
    console.warn = real.warn;
  }
}

test("the headline figures leave the timer jobs out", async () => {
  const { data, asked } = await get("/kpis");
  assert.equal(data._source, "ae");
  assert.equal(data.jobsLeftOut, true);
  assert.equal(data.p95, 100);
  assert.equal(data.longTaskCount, 0);
  // The request volume chart still counts every request.
  assert.ok(asked.filter((q) => q.includes("toStartOfInterval")).every((q) => !q.includes(JOBS)));
});

test("a refused condition gives the unfiltered figures, not the mock", async () => {
  const { data } = await get("/kpis", { refuses: true });
  assert.equal(data._source, "ae");
  assert.equal(data.jobsLeftOut, false);
  assert.equal(data.p95, 4000);
});

test("the daily trend: latency without the jobs, server errors with them", async () => {
  const { data } = await get("/daily-trend");
  assert.equal(data.jobsLeftOut, true);
  assert.equal(data.p95.at(-1), 100);
  assert.equal(data.errors.at(-1), 1);
  const refused = await get("/daily-trend", { refuses: true });
  assert.equal(refused.data.jobsLeftOut, false);
  assert.equal(refused.data.p95.at(-1), 4000);
});

test("the page says what the figures cover", () => {
  const page = readFileSync("src/pages/admin/health.tsx", "utf8");
  assert.match(page, /leave out the system's own timer jobs/);
  assert.match(page, /Timer jobs could not be left out this time/);
});

test("the warm job times each step, in its log line and its reply", () => {
  const worker = readFileSync("src/api/worker.ts", "utf8");
  const job = worker.slice(worker.indexOf('app.post("/api/internal/warm-lists"'), worker.indexOf('"/api/internal/process-email-outbox"'));
  assert.match(job, /await timed\("punches"/);
  assert.match(job, /if \(hasTime\(\)\) await timed\(name, step\);/);
  assert.match(job, / ms=\[\$\{Object\.entries\(ms\)/);
  assert.match(job, /c\.json\(\{ ok: true, elapsedMs, ms, /);
});
