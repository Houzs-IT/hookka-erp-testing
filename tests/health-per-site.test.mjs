// health-per-site.test.mjs — BUG-2026-12-25-959.
// Production and the test site write into one dataset; System Health and the alert
// email must read one site at a time.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { default: feRum } = await import("../src/api/routes/fe-rum.ts");
const { siteClause } = await import("../src/api/routes/admin-health.ts");

test("siteClause: points without a label count as production", () => {
  assert.equal(siteClause("staging"), "blob7 = 'staging'");
  assert.equal(siteClause("production"), "blob7 != 'staging'");
});

test("every front-end point carries its site as blob7", async () => {
  for (const [host, site] of [
    ["https://staging.hookka-erp-testing.pages.dev", "staging"],
    ["https://erp.hookka.com", "production"],
  ]) {
    const points = [];
    const res = await feRum.request(
      `${host}/event`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ events: [
          { kind: "error", route: "/a", msg: "boom", stack: "s", ts: 1 },
          { kind: "perf", route: "/a", metric: "lcp", value: 1, ts: 1 },
          { kind: "api", route: "/a", endpoint: "/api/x", method: "GET", status: 200, value: 1, ts: 1 },
          { kind: "stuck", route: "/a", value: 1, ts: 1 },
        ] }),
      },
      { ERP_METRICS: { writeDataPoint: (p) => points.push(p.blobs) } },
    );
    assert.equal(res.status, 200);
    assert.deepEqual(points.map((b) => b[0]), ["fe_error", "fe_perf", "fe_api", "fe_stuck"]);
    assert.deepEqual(points.map((b) => b[6]), [site, site, site, site]);
    assert.deepEqual(points[0].slice(0, 6), ["fe_error", "/a", "boom", "s", "", ""]);
    assert.deepEqual(points[1].slice(0, 6), ["fe_perf", "/a", "lcp", "", "", ""]);
    assert.deepEqual(points[2].slice(0, 6), ["fe_api", "/a", "/api/x", "GET", "", "200"]);
    assert.deepEqual(points[3].slice(0, 6), ["fe_stuck", "/a", "", "", "", ""]);
  }
});

test("no System Health query mixes the two sites", () => {
  const lines = readFileSync("src/api/routes/admin-health.ts", "utf8").replace(/\r\n/g, "\n").split("\n");
  let seen = 0;
  lines.forEach((l, i) => {
    if (!/blob1 = '(req|fe_error|fe_perf|fe_api|fe_stuck|slow_sql)'/.test(l)) return;
    if (/^\s*(pct_full|spark_bucket|fe_perf_all):/.test(l) || /^\s*\/\//.test(l)) return;
    seen += 1;
    assert.match(`${l}\n${lines[i + 1]}`, /\$\{only\}|blob7|siteClause/, `line ${i + 1}: ${l.trim()}`);
  });
  assert.ok(seen >= 15, `only ${seen} queries found`);
});
