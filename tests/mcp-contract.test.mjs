// MCP contract (Track M): every number tool declares registered metrics, every
// quick answer carries as_of and full metric entries, the not-defined rule and
// metric_definition are wired, and report_wrong_answer exists.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { answerFor, SEED_NOW } from "./_mcp-golden.mjs";

const M = await import("../src/api/lib/mcp-metrics.ts");
const mcp = await import("../src/api/routes/mcp.ts");
const { STRUCTURED_TOOLS } = await import("../src/api/lib/mcp-visibility.ts");
const { summariseDataGaps } = await import("../src/api/lib/mcp-proactive.ts");
const ROUTE = readFileSync(new URL("../src/api/routes/mcp.ts", import.meta.url), "utf8");
const TOOL_NAMES = new Set(mcp.TOOLS.map((t) => t.name));

test("registry: every metric has every field, a unique id and a known freshness", () => {
  assert.ok(M.METRICS.length >= 40);
  assert.equal(new Set(M.METRICS.map((m) => m.id)).size, M.METRICS.length);
  for (const m of M.METRICS) {
    assert.match(m.id, /^hookka\.[a-z_]+\.[a-z0-9_]+$/, m.id);
    for (const k of ["label", "definition_text", "source", "formula", "grain", "owner_role"]) assert.ok(typeof m[k] === "string" && m[k].trim(), `${m.id}.${k}`);
    assert.ok(Array.isArray(m.filters), `${m.id}.filters`);
    assert.ok(["live", "books_posted"].includes(m.freshness.kind), `${m.id}.freshness`);
    assert.ok(m.freshness.how, `${m.id}.freshness.how`);
    if (m.freshness.kind !== "live") assert.match(m.stale_after ?? "", /^\d+d$/, `${m.id}.stale_after`);
    assert.ok(Number.isInteger(m.version) && m.version >= 1, `${m.id}.version`);
  }
});

test("bindings: every number tool declares metric ids that exist, and no metric is orphaned", () => {
  const bound = new Set();
  for (const [tool, binds] of Object.entries(M.TOOL_METRICS)) {
    assert.ok(binds.length, `${tool} declares no metric`);
    for (const b of binds) {
      assert.ok(M.metricById(b.id), `${tool} -> ${b.id} is not in mcp/metrics.json`);
      bound.add(b.id);
    }
  }
  assert.deepEqual(M.METRICS.map((m) => m.id).filter((id) => !bound.has(id)), []);
});

test("tools: every number tool is a real tool, and every quick answer is a number tool", () => {
  for (const t of M.NUMBER_TOOLS) assert.ok(TOOL_NAMES.has(t), `${t} is not in TOOLS`);
  for (const t of STRUCTURED_TOOLS) assert.ok(M.NUMBER_TOOLS.has(t), `quick answer ${t} has no registered metric`);
});

test("data_gaps: every gap the summary can give has an owner metric", () => {
  const s = summariseDataGaps({ today: "2026-12-20", origin: "https://hookka.zztest.invalid", setupIncomplete: [], costSummary: {}, salesOrders: [], workers: [], suppliers: [], bindings: [] });
  assert.deepEqual(Object.keys(s.gaps).sort(), Object.keys(M.GAP_CHECKS).sort());
  for (const k of Object.keys(M.GAP_CHECKS)) assert.notEqual(M.gapOwner(k), "ERP admin", k);
});

test("answers: every quick answer carries as_of, and every metric entry is complete", async () => {
  mock.timers.enable({ apis: ["Date"], now: SEED_NOW });
  try {
    let checked = 0;
    for (const tool of M.NUMBER_TOOLS) {
      const r = await answerFor({ principal: "admin", tool, args: { query: "ZZTEST-RM-1", customer: "ZZTEST Customer A", product: "ZZTEST-P-1" } });
      if (r.isError) continue;
      const body = JSON.parse(r.text.replace(/^Fields hidden for this person: .*\.\n/, ""));
      assert.match(body.as_of ?? "", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/, `${tool} has no as_of`);
      assert.ok(Array.isArray(body.metrics), `${tool} has no metrics[]`);
      for (const m of body.metrics) {
        for (const k of ["metric", "definition", "source", "as_of"]) assert.ok(typeof m[k] === "string" && m[k], `${tool} ${m.metric} ${k}`);
        assert.equal(typeof m.stale, "boolean", `${tool} ${m.metric} stale`);
        assert.ok("value" in m);
      }
      checked += 1;
    }
    assert.ok(checked >= 20, `only ${checked} quick answers could be checked`);
  } finally {
    mock.timers.reset();
  }
});

test("wiring: metrics are added before the answer cache, and metric_definition and the rule are served", () => {
  const add = ROUTE.indexOf("result = withMetricsResult(name, result, t0)");
  const cache = ROUTE.indexOf("answerCache.set(cacheKey");
  assert.ok(add > 0 && add < cache, "withMetricsResult must run before the answer cache is filled");
  assert.ok(TOOL_NAMES.has("metric_definition"));
  assert.ok(mcp.INSTRUCTIONS.includes(M.METRIC_RULE));
  assert.ok(mcp.INSTRUCTIONS.includes("not defined in Hookka ERP"));
});

test("report_wrong_answer exists, and its metric definition comes from the registry first", () => {
  assert.ok(TOOL_NAMES.has("report_wrong_answer"));
  assert.match(mcp.INSTRUCTIONS, /report_wrong_answer/);
  assert.equal(mcp.metricDefinition("hookka.sales.orders_rm"), M.metricById("hookka.sales.orders_rm").definition_text);
});
