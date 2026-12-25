// label-prs-workflow.test.mjs — GitHub refuses `pull_request_target` on public
// repos since 2026-12-02: "Label PRs" failed at start-up 273 times in three
// weeks and 186 pull requests stayed without a label.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const DIR = ".github/workflows/";

test("no workflow uses an event GitHub refuses on a public repo", () => {
  const bad = readdirSync(DIR).filter((f) => /^\s*(pull_request_target:|on:.*pull_request_target)/m.test(readFileSync(DIR + f, "utf8")));
  assert.deepEqual(bad, []);
});

test("Label PRs stays green on a PR from a fork, whose token cannot write", () => {
  assert.match(readFileSync(DIR + "label-prs.yml", "utf8"), /if: github\.event\.pull_request\.head\.repo\.full_name == github\.repository\r?\n/);
});
