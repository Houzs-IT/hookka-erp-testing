// ---------------------------------------------------------------------------
// deploy-workflow-gates.test.mjs — deploy.yml runs the tests in parts and the
// typecheck beside them (2026-12-25). A part missing from the list would drop a
// quarter of the suite without anything turning red, and a `deploy` job that
// does not wait, or that is skipped instead of failing, would let a red tree out.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (f) => readFileSync(f, "utf8").replace(/\r\n/g, "\n");
const wf = read(".github/workflows/deploy.yml");

/** The text of one job, without comment lines. */
function job(name) {
  const jobs = wf.slice(wf.indexOf("\njobs:\n") + 7);
  const at = jobs.search(new RegExp(`^  ${name}:$`, "m"));
  assert.ok(at >= 0, `deploy.yml has no job "${name}"`);
  const rest = jobs.slice(at + 2);
  const next = rest.search(/\n {2}[\w-]+:\n/);
  return (next < 0 ? rest : rest.slice(0, next)).split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
}

test("every part of the test suite is listed, 1 to N", () => {
  const shards = job("test").match(/shard: \[([\d, ]+)\]/)[1].split(",").map(Number);
  assert.deepEqual(shards, shards.map((_, i) => i + 1));
  assert.ok(shards.length > 1);
  assert.match(job("test"), /fail-fast: false/);
});

test("CI runs a Node with node:sqlite, so the tests on real SQL are not skipped there", () => {
  const action = read(".github/actions/setup-node-modules/action.yml");
  assert.ok(Number(action.match(/node-version: (\d+)/)[1]) >= 24);
  assert.match(action, /-node24-/, "packages built for another Node must not be restored");
});

test("a part runs the npm test command, only split", () => {
  const run = job("test").match(/run: (node .*)/)[1];
  const split = " --test-shard=${{ matrix.shard }}/${{ strategy.job-total }}";
  assert.ok(run.includes(split), "the total must be the number of parts, not a typed number");
  assert.equal(run.replace(split, ""), JSON.parse(read("package.json")).scripts.test);
});

test("tests and typecheck block: no opt-out, no condition", () => {
  for (const name of ["test", "typecheck"]) {
    assert.doesNotMatch(job(name), /continue-on-error/, name);
    assert.doesNotMatch(job(name), /^ {4}if:/m, name);
  }
  assert.match(job("typecheck"), /run: npm run typecheck:app/);
});

test("deploy waits for both and turns red, not skipped, when one failed", () => {
  const deploy = job("deploy");
  assert.match(deploy, /^ {4}needs: \[test, typecheck\]$/m);
  assert.match(deploy, /^ {4}if: \$\{\{ !cancelled\(\) \}\}$/m);
  const first = deploy.slice(deploy.indexOf("    steps:\n") + 11).split("\n      - ")[0];
  assert.match(first, /^ {6}- name: Stop unless tests and typecheck passed/);
  assert.match(first, /if: needs\.test\.result != 'success' \|\| needs\.typecheck\.result != 'success'/);
  assert.match(first, /exit 1/);
  // A status function in a later step would run it after that stop.
  assert.doesNotMatch(deploy.slice(deploy.indexOf("steps:")), /always\(\)|failure\(\)|cancelled\(\)/);
});

test("a deploy of main is never cancelled by a newer one", () => {
  assert.match(wf, /cancel-in-progress: \$\{\{ github\.ref != 'refs\/heads\/main' \}\}/);
});

test("lint stays non-blocking and outside the deploy", () => {
  assert.doesNotMatch(wf, /run: npm run lint/);
  assert.match(read(".github/workflows/lint.yml"), /name: Lint \(app\)\n\s+continue-on-error: true\n\s+run: npm run lint:app/);
});

test("main typechecks everything; only a pull request starts from a saved state", () => {
  const steps = job("typecheck").split("\n      - ").slice(1);
  const restore = steps.filter((s) => /cache\/restore@|actions\/cache@/.test(s));
  assert.equal(restore.length, 1);
  assert.match(restore[0], /if: github\.event_name == 'pull_request'\n/);
  const save = steps.filter((s) => /cache\/save@/.test(s));
  assert.equal(save.length, 1);
  assert.match(save[0], /if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'\n/);
  const file = read("tsconfig.app.json").match(/"tsBuildInfoFile": "\.\/([^"]+)"/)[1];
  assert.doesNotMatch(file, /node_modules/, "worktrees can share node_modules, not each other's state");
  for (const s of [...restore, ...save]) assert.ok(s.includes(`path: ${file}\n`), "the file the compiler writes");
});

// Every release renames files that open tabs still ask for. With a cap of 4000 they
// were kept about 14 hours (BUG: deploy logs of 29-30 Dec 2026).
test("old page files are carried for days, under the Pages limit, and old caches go", () => {
  const BUILD_FILES = 600; // one build: 566 on 30 Dec 2026
  const cap = Number(/^ +MAX_CARRIED=(\d+)$/m.exec(wf)[1]);
  assert.ok(cap >= 10 * BUILD_FILES, `cap ${cap}`);
  assert.ok(cap + BUILD_FILES < 15000, `cap ${cap} is at the warning`);
  const deploy = job("deploy");
  assert.match(deploy, /^ {6}actions: write$/m);
  const steps = deploy.split("\n      - ");
  const save = steps.findIndex((s) => s.startsWith("name: Save assets for the next deploy"));
  const prune = steps[save + 1];
  assert.match(prune, /^name: Remove older asset history caches/);
  assert.match(prune, /continue-on-error: true/);
  assert.match(prune, /^ {8}timeout-minutes: 5$/m, "a hanging removal does not hold the release");
  assert.match(prune, /--ref "\$GITHUB_REF" --key "asset-history-\$\{GITHUB_REF_NAME\}-"/);
  assert.match(prune, /--sort created_at --order desc/);
  assert.match(prune, /\.\[[23]:\]\[\]\.id/, "keeps the newest two or three");
});
