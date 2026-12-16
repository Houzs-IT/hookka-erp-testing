// Golden exam, stage A (Track M): about 30 questions with known answers, run
// through the real callTool path against the ZZTEST seed (mcp/golden/). The
// score may never drop below mcp/golden/baseline.json; lowering the baseline
// needs a reviewed PR with the exam-baseline-lowered label
// (.github/workflows/mcp-exam-baseline.yml).
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { answerFor, BASELINE, CASES, passes, SEED, SEED_NOW } from "./_mcp-golden.mjs";
import { baselineErrors, compareExam } from "../scripts/check-exam-baseline.mjs";

test("the exam has at least 30 cases with unique ids and checks", () => {
  assert.ok(CASES.length >= 30, `only ${CASES.length} cases`);
  assert.equal(new Set(CASES.map((c) => c.id)).size, CASES.length);
  for (const c of CASES) assert.ok(c.checks?.length, `${c.id} has no checks`);
});

test("baseline.json holds an integer score between 0 and the number of cases", () => {
  assert.ok(Number.isInteger(BASELINE.total) && BASELINE.total === CASES.length, "baseline total must be the integer number of cases");
  assert.ok(Number.isInteger(BASELINE.score) && BASELINE.score >= 0 && BASELINE.score <= BASELINE.total, `baseline score must be an integer in 0..${BASELINE.total}`);
  assert.deepEqual(baselineErrors(BASELINE, CASES.length), []);
});

test("the baseline guard: lowering, changing or deleting a case, a seed value, a principal or the grading code needs the label; adding a case is free", () => {
  const base = { baseline: { score: 2, total: 2 }, cases: [{ id: "a", checks: [1] }, { id: "b", checks: [2] }], seed: { routes: { x: { rows: [1, 2] } } } };
  const same = structuredClone(base);
  assert.deepEqual(compareExam(base, same), { errors: [], needsLabel: [] });
  const added = { ...structuredClone(base), baseline: { score: 3, total: 3 }, cases: [...base.cases, { id: "c", checks: [3] }], seed: { routes: { x: { rows: [1, 2] }, y: { rows: [3] } }, more: 1 } };
  assert.deepEqual(compareExam(base, added), { errors: [], needsLabel: [] });
  assert.equal(compareExam(base, { ...added, seed: { routes: { x: { rows: [1, 2, 3] } } } }).needsLabel.length, 1);
  assert.equal(compareExam(base, { ...same, baseline: { score: 1, total: 2 } }).needsLabel.length, 1);
  assert.equal(compareExam(base, { ...same, cases: [base.cases[0], { id: "b", checks: [9] }] }).needsLabel.length, 1);
  assert.equal(compareExam(base, { ...same, baseline: { score: 1, total: 1 }, cases: [base.cases[0]] }).needsLabel.length, 2);
  assert.ok(compareExam(base, { ...same, seed: { routes: { x: { rows: [1, 9] } } } }).needsLabel.length >= 1);
  for (const score of [2.5, -1, 3, "2", null, 1e9]) assert.ok(compareExam(base, { ...same, baseline: { score, total: 2 } }).errors.length, `score ${JSON.stringify(score)} must fail`);
  assert.ok(compareExam(base, { ...same, baseline: { score: 2, total: 5 } }).errors.length, "total must equal the case count");
  assert.deepEqual(compareExam(null, { baseline: BASELINE, cases: CASES, seed: SEED }), { errors: [], needsLabel: [] });
  // principals: anything new under an existing principal, or a principal route shadowing a shared one, needs the label; a new principal is free
  const pbase = { ...structuredClone(base), seed: { routes: { "/api/x": { body: 1 } }, principals: { p: { role: "R", deny: [] } } } };
  const withP = (principals) => ({ ...structuredClone(pbase), seed: { ...structuredClone(pbase.seed), principals } });
  assert.equal(compareExam(pbase, withP({ p: { role: "R", deny: [], routes: { "/api/y": { body: 2 } } } })).needsLabel.length, 1);
  assert.equal(compareExam(pbase, withP({ p: { role: "R", deny: [], permissions: ["x:read"] } })).needsLabel.length, 1);
  assert.deepEqual(compareExam(pbase, withP({ p: { role: "R", deny: [] }, q: { role: "Q", deny: [] } })).needsLabel, []);
  assert.equal(compareExam(pbase, withP({ p: { role: "R", deny: [] }, q: { role: "Q", deny: [], routes: { "/api/x": { body: 9 } } } })).needsLabel.length, 1);
  // inside an existing shared route: rows, fields, variants, filters, the list flag all need the label; a brand-new route path is free
  const rbase = { ...structuredClone(base), seed: { routes: { "/api/x": { list: true, rows: [{ a: 1 }] } }, principals: {} } };
  const withR = (routes) => ({ ...structuredClone(rbase), seed: { routes, principals: {} } });
  assert.equal(compareExam(rbase, withR({ "/api/x": { list: true, rows: [{ a: 1 }, { a: 2 }] } })).needsLabel.length, 1);
  assert.equal(compareExam(rbase, withR({ "/api/x": { list: true, rows: [{ a: 1, b: 2 }] } })).needsLabel.length, 1);
  assert.equal(compareExam(rbase, withR({ "/api/x": { list: true, rows: [{ a: 1 }], filters: { s: "a" } } })).needsLabel.length, 1);
  assert.equal(compareExam(rbase, withR({ "/api/x": { list: true, rows: [{ a: 1 }], variants: [] } })).needsLabel.length, 1);
  assert.deepEqual(compareExam(rbase, withR({ "/api/x": { list: true, rows: [{ a: 1 }] }, "/api/new": { body: 1 } })).needsLabel, []);
  // grading code
  const gbase = { ...structuredClone(base), files: { "tests/_mcp-golden.mjs": "a", "tests/mcp-exam.test.mjs": "b" } };
  assert.deepEqual(compareExam(gbase, structuredClone(gbase)).needsLabel, []);
  assert.equal(compareExam(gbase, { ...structuredClone(gbase), files: { "tests/_mcp-golden.mjs": "a2", "tests/mcp-exam.test.mjs": "b" } }).needsLabel.length, 1);
  assert.equal(compareExam(gbase, { ...structuredClone(gbase), files: { "tests/_mcp-golden.mjs": "a" } }).needsLabel.length, 1);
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
    assert.ok(Number.isInteger(BASELINE.score) && BASELINE.score >= 0 && BASELINE.score <= CASES.length, "baseline score must be an integer in 0..total");
    assert.ok(score >= BASELINE.score, `score ${score} is below the baseline ${BASELINE.score}. Failed:\n${failed.join("\n")}`);
  } finally {
    mock.timers.reset();
  }
});
