// The weekly MCP self-improvement loop (scripts/mcp-self-improve.mjs): it exits
// cleanly without its secrets, and its checks keep anything from a ticket out
// of the public repository. No network, no Claude call, no git here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const S = await import("../scripts/mcp-self-improve.mjs");
const M = await import("../src/api/lib/mcp-metrics.ts");

test("self-improve: no secrets = skipped, exit 0, nothing touched", async () => {
  assert.deepEqual(S.missingSecrets({}), ["ANTHROPIC_API_KEY", "IT_HUB_URL", "IT_HUB_API_KEY"]);
  assert.deepEqual(S.missingSecrets({ ANTHROPIC_API_KEY: "x", IT_HUB_URL: " ", IT_HUB_API_KEY: "y" }), ["IT_HUB_URL"]);
  assert.equal(await S.main({}), 0);
  const env = { PATH: process.env.PATH, HOME: process.env.HOME ?? "" };
  const out = execFileSync(process.execPath, ["--import", "tsx/esm", "scripts/mcp-self-improve.mjs"], { cwd: new URL("..", import.meta.url), env, encoding: "utf8" });
  assert.match(out, /skipped, secret\(s\) not set: ANTHROPIC_API_KEY, IT_HUB_URL, IT_HUB_API_KEY/);
});

test("self-improve: tickets are reduced to question, metric and the two values (no reporter)", () => {
  const t = { id: "T1", reporter_name: "ZZTEST Person", reporter_email: "zz@example.invalid", meta: { question: "AR over 90 days", metric_id: "hookka.ar.over_90_rm", mcp_value: "RM 1", staff_value: "RM 2", staff_id: "u1" } };
  for (const body of [[t], { data: [t] }, { tickets: [t] }, { data: { tickets: [t] } }]) assert.deepEqual(S.extractTickets(body), [{ question: "AR over 90 days", metric_id: "hookka.ar.over_90_rm", ai_value: "RM 1", staff_value: "RM 2" }]);
  assert.deepEqual(S.extractTickets({ data: [{ meta: {} }] }), []);
  assert.deepEqual(S.extractNoGuide({ noGuide: [{ tool: "how_to", question: "how to close the month", count: 3, lastAt: "x" }] }), [{ tool: "how_to", question: "how to close the month", count: 3 }]);
});

test("self-improve: only plain-KPI drafts pass (public repo); names, figures and ticket words are dropped", () => {
  const ctx = {
    metricIds: new Set(M.METRICS.map((m) => m.id)),
    tools: new Set(["sales_summary"]),
    existingQuestions: new Set(["AR over 90 days"]),
    questionScope: M.questionScope,
    ticketVocab: S.ticketWords([{ question: "How much does Kenanga Furniture owe", ai_value: "", staff_value: "" }]),
    knownWords: new Set(["sales"]),
  };
  const { cases, aliases, descriptions, dropped } = S.validateProposal(
    {
      cases: [
        { question: "debtors past 90 days", expect: "metric", metric_id: "hookka.ar.over_90_rm" },
        { question: "How much does Kenanga Furniture owe", expect: "erp_get", metric_id: null },
        { question: "How much does ZZTEST owe", expect: "erp_get", metric_id: null },
        { question: "AR over 90 days", expect: "metric", metric_id: "hookka.ar.over_90_rm" },
        { question: "sales over RM 50000", expect: "erp_get", metric_id: null },
        { question: "net margin", expect: "metric", metric_id: "hookka.no.such" },
      ],
      aliases: [{ metric_id: "hookka.ar.over_90_rm", alias: "debtors past 90 days" }, { metric_id: "hookka.ar.total_rm", alias: "what Kenanga owes" }],
      descriptions: [
        { tool: "sales_summary", description: "Company sales this month in RM: sales orders, delivered and invoiced, with the same days last month.", why: "" },
        { tool: "sales_summary", description: "Use this when Kenanga Furniture asks about sales this month and the figures they see.", why: "" },
        { tool: "nope", description: "x".repeat(60), why: "" },
      ],
    },
    ctx,
  );
  assert.deepEqual(cases.map((c) => c.question), ["debtors past 90 days", "How much does ZZTEST owe"]);
  assert.deepEqual(aliases, [{ metric_id: "hookka.ar.over_90_rm", alias: "debtors past 90 days" }]);
  assert.equal(descriptions.length, 1);
  assert.ok(dropped.length >= 6);
});

test("self-improve: new cases are appended after the last id; aliases and descriptions apply cleanly", () => {
  const built = S.buildCases([{ question: "ar total", expect: "metric", metric_id: "hookka.ar.total_rm" }, { question: "sales of ZZTEST", expect: "erp_get" }, { question: "EBITDA", expect: "not_defined" }], [{ id: "hk-09" }, { id: "hk-139" }]);
  assert.deepEqual(built.map((c) => c.id), ["hk-140", "hk-141", "hk-142"]);
  assert.deepEqual(built[0].checks, [{ path: "matched", equals: true }, { path: "metrics.0.id", equals: "hookka.ar.total_rm" }]);
  assert.equal(built[1].checks[1].contains, "erp_get");
  assert.equal(built[2].checks[2].contains, "not defined");
  const reg = { metrics: [{ id: "a", aliases: ["x"] }, { id: "b" }] };
  const { registry, added } = S.applyAliases(reg, [{ metric_id: "a", alias: "x" }, { metric_id: "b", alias: "y" }, { metric_id: "c", alias: "z" }]);
  assert.equal(added, 1);
  assert.deepEqual(registry.metrics[1].aliases, ["y"]);
  assert.deepEqual(reg.metrics[1].aliases, undefined, "the input is not changed");
});

test("child processes get no secrets; the branch is unique per run; the SDK is pinned", async () => {
  const env = S.minimalEnv({ PATH: "/bin", HOME: "/h", ANTHROPIC_API_KEY: "zztest-a", IT_HUB_API_KEY: "zztest-b", HOOKKA_QUESTION_LOG_TOKEN: "zztest-c", GH_TOKEN: "zztest-d", GITHUB_TOKEN: "zztest-e", MCP_SELF_IMPROVE_PR_TOKEN: "zztest-f" }, { MCP_EXAM_DUMP: "/tmp/x" });
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "HUSKY", "MCP_EXAM_DUMP", "PATH"]);
  assert.equal(S.branchName("2026-12-21", { GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2" }), "auto/mcp-self-improve-2026-12-21-123-2");
  assert.notEqual(S.branchName("2026-12-21", { GITHUB_RUN_ID: "123" }), S.branchName("2026-12-21", { GITHUB_RUN_ID: "124" }));
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(pkg.devDependencies["@anthropic-ai/sdk"], /^\d+\.\d+\.\d+$/, "exact version");
  const wf = readFileSync(new URL("../.github/workflows/mcp-self-improve.yml", import.meta.url), "utf8");
  assert.doesNotMatch(wf, /npm install/);
  assert.match(wf, /persist-credentials: false/);
  const src = readFileSync(new URL("../scripts/mcp-self-improve.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /\.\.\.process\.env/, "no child process inherits the whole environment");
});

test("self-improve: ZZTEST is a bare word only; a prefixed real name, a Chinese name or a mention never passes", () => {
  const q = M.questionScope;
  assert.equal(S.safeQuestion("How much does ZZTEST owe", q), true);
  assert.equal(S.safeQuestion("How much does zztest owe", q), true);
  for (const bad of ["How much does ZZTEST-tan-ah-kow owe", "How much does ZZTESTTanAhKow owe", "How much does ZZTestName owe", "How much does ZZTEST_tan owe", "How much does 陈亚狗 owe", "应收账款 ZZTEST", "How much does @tanahkow owe", "sales for #12 this month", "see [AR](x) aging", "sales at //example", "sales on www.example"]) {
    assert.equal(S.safeQuestion(bad, q), false, bad);
  }
  for (const bad of ["@tan", "应收", "#1 sales", "a](b", "x//y", "www.x"]) assert.equal(S.unsafePublicText(bad), true, bad);
  assert.equal(S.unsafePublicText("debtors past 90 days"), false);
  const ctx = { metricIds: new Set(M.METRICS.map((m) => m.id)), tools: new Set(["sales_summary"]), existingQuestions: new Set(), questionScope: q, ticketVocab: new Set(), knownWords: new Set() };
  const out = S.validateProposal(
    {
      cases: [{ question: "How much does ZZTEST-tan-ah-kow owe", expect: "erp_get", metric_id: null }, { question: "陈亚狗 欠多少", expect: "erp_get", metric_id: null }, { question: "How much does @tanahkow owe", expect: "erp_get", metric_id: null }],
      aliases: [{ metric_id: "hookka.ar.over_90_rm", alias: "ZZTESTName debts" }, { metric_id: "hookka.ar.over_90_rm", alias: "逾期应收" }],
      descriptions: [{ tool: "sales_summary", description: "Company sales this month: ask @someone or see www.example for the figures.", why: "" }, { tool: "sales_summary", description: "公司本月销售额，包括订单、已交付和已开票，与上月同期对比。".repeat(2), why: "" }],
    },
    ctx,
  );
  assert.deepEqual([out.cases, out.aliases, out.descriptions], [[], [], []]);
});

test("self-improve: tool descriptions are counted, never written into source, the PR body or a log", () => {
  assert.equal(S.applyDescription, undefined, "no function writes a description into src/api/routes/mcp.ts");
  assert.deepEqual(S.COMMITTED_FILES, ["mcp/metrics.json", "mcp/golden/cases.jsonl", "mcp/golden/baseline.json"]);
  const ctx = { metricIds: new Set(), tools: new Set(["sales_summary"]), existingQuestions: new Set(), questionScope: M.questionScope, ticketVocab: new Set(), knownWords: new Set() };
  const text = "Company sales this month in RM: sales orders, delivered and invoiced, with the same days last month.";
  const { descriptions } = S.validateProposal({ descriptions: [{ tool: "sales_summary", description: text, why: "because" }] }, ctx);
  assert.deepEqual(descriptions, [{ tool: "sales_summary" }], "the kept draft carries no text to publish");
  const src = readFileSync(new URL("../scripts/mcp-self-improve.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /writeFileSync\(P\("src\//, "nothing under src/ is written");
  assert.doesNotMatch(src, /\.description\b[^\n]*\n?[^\n]*body/, "no description text in the PR body");
  assert.doesNotMatch(src, /e\.message/, "logs print the error class only");
});

test("self-improve: a failure is logged by its class only", () => {
  class HttpStatusError extends Error {}
  assert.equal(S.errorClass(new HttpStatusError("GET https://hub.invalid/x?key=zztest 401")), "HttpStatusError");
  assert.equal(S.errorClass(new TypeError("fetch failed: https://hub.invalid")), "TypeError");
  assert.equal(S.errorClass("x"), "error");
});
