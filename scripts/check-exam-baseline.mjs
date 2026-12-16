#!/usr/bin/env node
// check-exam-baseline.mjs — the guard on the MCP golden exam (mcp/golden/).
//
// The exam (tests/mcp-exam.test.mjs) fails when its score drops below
// mcp/golden/baseline.json. This guard stops the yardstick itself from being
// bent without review: on a PR, compared with the base branch,
//   - baseline.json must hold an integer score between 0 and total, and total
//     must equal the number of cases;
//   - lowering the score, changing or deleting an existing case, or changing /
//     removing a seed.json value that exists on the base branch needs the
//     exam-baseline-lowered label (adding new cases or new seed values is free).
//
//   BASE_REF=main LOWER_OK=true|false node scripts/check-exam-baseline.mjs
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DIR = "mcp/golden";
export const LABEL = "exam-baseline-lowered";

const parseCases = (text) =>
  text
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));

/** Every leaf of a JSON value as "path" -> JSON string. */
function leaves(v, path = "", out = new Map()) {
  if (v && typeof v === "object") {
    const entries = Array.isArray(v) ? v.map((x, i) => [String(i), x]) : Object.entries(v);
    if (!entries.length) out.set(path, JSON.stringify(v));
    for (const [k, x] of entries) leaves(x, path ? `${path}/${k}` : k, out);
  } else out.set(path, JSON.stringify(v));
  return out;
}

/** The baseline's own shape: errors that no label excuses. */
export function baselineErrors(baseline, caseCount) {
  const errs = [];
  if (!baseline || typeof baseline !== "object") return ["baseline.json is not an object"];
  const { score, total } = baseline;
  if (!Number.isInteger(total) || total !== caseCount) errs.push(`baseline total must be the integer number of cases (${caseCount}), got ${JSON.stringify(total)}`);
  if (!Number.isInteger(score) || score < 0 || score > caseCount) errs.push(`baseline score must be an integer between 0 and ${caseCount}, got ${JSON.stringify(score)}`);
  return errs;
}

/**
 * Compare the base branch's exam with this PR's. base / head: { baseline, cases, seed } (base may be null: a new exam).
 * Returns { errors (always fail), needsLabel (fail unless labelled) }.
 */
export function compareExam(base, head) {
  const errors = baselineErrors(head.baseline, head.cases.length);
  const needsLabel = [];
  if (!base) return { errors, needsLabel };
  const baseScore = Number.isInteger(base.baseline?.score) ? base.baseline.score : 0;
  if (Number.isInteger(head.baseline?.score) && head.baseline.score < baseScore) needsLabel.push(`the baseline score goes down from ${baseScore} to ${head.baseline.score}`);
  const now = new Map(head.cases.map((c) => [c.id, JSON.stringify(c)]));
  for (const c of base.cases) {
    if (!now.has(c.id)) needsLabel.push(`case ${c.id} is deleted`);
    else if (now.get(c.id) !== JSON.stringify(c)) needsLabel.push(`case ${c.id} is changed`);
  }
  const was = leaves(base.seed ?? {});
  const is = leaves(head.seed ?? {});
  const changed = [...was].filter(([k, v]) => is.get(k) !== v).map(([k]) => k);
  if (changed.length) needsLabel.push(`seed.json values the existing cases may depend on are changed or removed: ${changed.slice(0, 10).join(", ")}${changed.length > 10 ? ` and ${changed.length - 10} more` : ""}`);
  return { errors, needsLabel };
}

function readHead() {
  return {
    baseline: JSON.parse(readFileSync(`${DIR}/baseline.json`, "utf8")),
    cases: parseCases(readFileSync(`${DIR}/cases.jsonl`, "utf8")),
    seed: JSON.parse(readFileSync(`${DIR}/seed.json`, "utf8")),
  };
}

function readBase(ref) {
  const show = (f) => {
    try {
      return execFileSync("git", ["show", `${ref}:${DIR}/${f}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
    } catch {
      return null;
    }
  };
  const b = show("baseline.json");
  if (b === null) return null;
  return { baseline: JSON.parse(b), cases: parseCases(show("cases.jsonl") ?? ""), seed: JSON.parse(show("seed.json") ?? "{}") };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const ref = `origin/${process.env.BASE_REF || "main"}`;
  const labelled = process.env.LOWER_OK === "true";
  let result;
  try {
    result = compareExam(readBase(ref), readHead());
  } catch (e) {
    console.error(`::error::mcp/golden could not be read: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  for (const e of result.errors) console.error(`::error::${e}`);
  for (const n of result.needsLabel) console.log(`${labelled ? "allowed by label" : "::error::needs the exam-baseline-lowered label"}: ${n}`);
  if (result.errors.length || (result.needsLabel.length && !labelled)) process.exit(1);
  console.log(`check-exam-baseline: OK${result.needsLabel.length ? ` (${LABEL})` : ""}`);
}
