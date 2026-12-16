// Golden exam, stage A (Track M): about 30 questions with known answers, run
// through the real callTool path against the ZZTEST seed (mcp/golden/). The
// score may never drop below mcp/golden/baseline.json; lowering the baseline
// needs a reviewed PR with the exam-baseline-lowered label
// (.github/workflows/mcp-exam-baseline.yml).
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { answerFor, BASELINE, CASES, passes, SEED_NOW } from "./_mcp-golden.mjs";

test("the exam has at least 30 cases with unique ids and checks", () => {
  assert.ok(CASES.length >= 30, `only ${CASES.length} cases`);
  assert.equal(new Set(CASES.map((c) => c.id)).size, CASES.length);
  for (const c of CASES) assert.ok(c.checks?.length, `${c.id} has no checks`);
});

test("the golden exam score does not drop below the baseline", async () => {
  mock.timers.enable({ apis: ["Date"], now: SEED_NOW });
  try {
    const failed = [];
    const dump = [];
    for (const c of CASES) {
      const r = await answerFor(c);
      const ok = !!r.isError === !!c.error && c.checks.every((ch) => passes(r.text, ch, r.logged));
      if (!ok) failed.push(`${c.id} ${c.tool}: ${c.note}`);
      if (process.env.MCP_EXAM_DUMP) dump.push({ id: c.id, ok, isError: r.isError, text: r.text });
    }
    if (process.env.MCP_EXAM_DUMP) writeFileSync(process.env.MCP_EXAM_DUMP, JSON.stringify(dump, null, 1));
    const score = CASES.length - failed.length;
    console.log(`golden exam: ${score}/${CASES.length} (baseline ${BASELINE.score}/${BASELINE.total})`);
    assert.equal(BASELINE.total, CASES.length, "baseline.json total must equal the number of cases: update the baseline in the same PR as the cases");
    assert.ok(score >= BASELINE.score, `score ${score} is below the baseline ${BASELINE.score}. Failed:\n${failed.join("\n")}`);
  } finally {
    mock.timers.reset();
  }
});
