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

test("units: every metric has one unit, and a question's unit never picks a metric in another unit", () => {
  for (const m of M.METRICS) {
    const u = M.unitOf(m);
    if (/\(RM\)/.test(m.label) || /_rm$/.test(m.id)) assert.equal(u, "money", m.id);
    else if (/\(%\)/.test(m.label) || /_pct$/.test(m.id)) assert.equal(u, "percent", m.id);
  }
  assert.deepEqual([...M.questionUnits("how many sales orders")], ["count"]);
  assert.deepEqual([...M.questionUnits("overdue PO amount")], ["money"]);
  assert.deepEqual([...M.questionUnits("net profit margin")], ["percent"]);
  assert.deepEqual([...M.questionUnits("December sales")], []);
  for (const [q, u] of [["how many invoices this month", "count"], ["AR count", "count"], ["uninvoiced RM", "money"], ["value of overdue pos", "money"], ["gross margin", "percent"]])
    for (const m of M.matchMetrics(q) ?? []) assert.equal(M.unitOf(m), u, `${q} -> ${m.id}`);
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
        assert.deepEqual(Object.keys(m).sort(), ["as_of", "metric", "stale", "value"], `${tool}: a metric entry is {metric, value, as_of, stale} only`);
        assert.ok(M.metricById(m.metric), `${tool} ${m.metric}`);
        assert.equal(m.as_of, body.as_of);
        assert.equal(typeof m.stale, "boolean", `${tool} ${m.metric} stale`);
      }
      checked += 1;
    }
    assert.ok(checked >= 20, `only ${checked} quick answers could be checked`);
  } finally {
    mock.timers.reset();
  }
});

test("matching: detail questions never get a company metric or a \"not defined\" refusal; company KPIs do", () => {
  for (const q of ["ZZ Furniture 这个月下了几张 SO", "发票 INV-2611-003 的总额", "11 月给 ABC 交了几套沙发", "Ahmad 今年请了几天假", "10 月付了供应商 Y 多少", "upholstery 部门有几个工人", "司机 Ali 上周送了几张 DO", "how many orders did ZZ Furniture place"]) {
    const o = M.metricDefinitionAnswer({ question: q });
    assert.equal(o.body.matched, false, q);
    assert.equal(o.note, "", q);
    assert.ok(!JSON.stringify(o.body).includes("not defined in Hookka ERP") || String(o.body.next).includes("Do NOT"), q);
  }
  assert.equal(M.metricDefinitionAnswer({ question: "upholstery workers" }).body.matched, false, "a department's workers is not workers_without_department");
  assert.equal(M.metricDefinitionAnswer({ question: "what is our customer satisfaction score" }).note, "no-guide");
  assert.equal(M.metricDefinitionAnswer({ question: "sales this month" }).body.metrics[0].id, "hookka.sales.orders_rm");
});

test("masking: a money metric is never reported when the ERP hid a money field", () => {
  const body = { salesOrdersRm: 0, unitsSold: { bedframeUnits: 3, sofaSets: 1 } };
  const ids = (b) => b.metrics.map((m) => m.metric);
  assert.ok(ids(M.attachMetrics("sales_summary", body, SEED_NOW)).includes("hookka.sales.orders_rm"));
  const masked = ids(M.attachMetrics("sales_summary", body, SEED_NOW, ["price"]));
  assert.ok(!masked.some(M.isMoneyMetric) && masked.includes("hookka.sales.bedframe_units"));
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

test("masked money: a hidden money family prints hidden (no access), never 0, a partial total or the amount", async () => {
  const { maskHiddenMoney, HIDDEN_MONEY } = await import("../src/api/lib/mcp-masked-money.ts");
  const body = {
    totalRm: 0, byCategoryRm: { sofa: 8000 }, rows: [{ code: "ZZTEST-RM-3", qty: 2, rm: 0, balance: 4 }], unitsSold: { sofaSets: 5 },
    previous: { totalRm: 0, changePct: 12 }, line: "Owed RM 1,234.50 by ZZTEST-RM-3", marginPct: 40, note: "Money in RM.",
  };
  const none = maskHiddenMoney(body, []);
  assert.equal(none.masked, false);
  assert.deepEqual(none.value, body);
  const { value, masked } = maskHiddenMoney(body, ["price"]);
  assert.equal(masked, true);
  assert.equal(value.totalRm, HIDDEN_MONEY);
  assert.equal(value.byCategoryRm, HIDDEN_MONEY, "a bucket the redactor did not know is hidden too");
  assert.deepEqual(value.rows, [{ code: "ZZTEST-RM-3", qty: 2, rm: HIDDEN_MONEY, balance: 4 }], "codes and quantities stay");
  assert.deepEqual(value.unitsSold, { sofaSets: 5 });
  assert.deepEqual(value.previous, { totalRm: HIDDEN_MONEY, changePct: HIDDEN_MONEY });
  assert.equal(value.line, `Owed RM ${HIDDEN_MONEY} by ZZTEST-RM-3`);
  assert.equal(value.marginPct, 40, "price hidden alone leaves cost figures to the cost rule");
  assert.equal(value.note, "Money in RM.");
  assert.match(String(value.moneyNote), /left out of every total/);
  assert.equal(maskHiddenMoney(body, ["cost"]).value.marginPct, HIDDEN_MONEY);
});
