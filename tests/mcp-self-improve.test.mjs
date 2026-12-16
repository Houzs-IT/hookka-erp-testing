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
  const src = 'a = { name: "t", description: "Old text." }';
  assert.equal(S.applyDescription(src, "Old text.", "New \"text\"."), 'a = { name: "t", description: "New \\"text\\"." }');
  assert.equal(S.applyDescription(src, "Missing.", "New."), null);
  assert.equal(S.applyDescription(`${src}${src}`, "Old text.", "New."), null, "two matches: not applied");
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
