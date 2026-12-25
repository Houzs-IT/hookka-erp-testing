// ship.test.mjs — scripts/ship.mjs against a throw-away "GitHub": what it
// pushes, what it puts on staging, and when it stops before doing either.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const top = mkdtempSync(join(tmpdir(), "ship-"));
test.after(() => rmSync(top, { recursive: true, force: true }));
const repo = join(top, "repo");
const env = { ...process.env, GIT_CONFIG_GLOBAL: join(top, "none"), GIT_CONFIG_NOSYSTEM: "1", SHIP_GH: join(top, "gh.mjs"),
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
for (const k of Object.keys(env)) if (/^GIT_(DIR|INDEX_FILE|WORK_TREE|PREFIX)$/.test(k)) delete env[k];
const git = (...a) => spawnSync("git", a, { cwd: repo, encoding: "utf8", env }).stdout.trim();
const put = (f, text) => { mkdirSync(dirname(join(repo, f)), { recursive: true }); writeFileSync(join(repo, f), text); };
const ship = (...a) => spawnSync(process.execPath, ["scripts/ship.mjs", ...a], { cwd: repo, encoding: "utf8", env });
const ghCalls = () => (existsSync(join(top, "gh.log")) ? readFileSync(join(top, "gh.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);

mkdirSync(repo);
writeFileSync(join(top, "gh.mjs"), `import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(top, "gh.log"))}, JSON.stringify({ args, body: args[1] === "create" ? readFileSync(0, "utf8") : "" }) + "\\n");
if (args[1] === "create") console.log("https://github.test/pull/1");
`);
spawnSync("git", ["init", "-q", "--bare", "-b", "main", join(top, "hub.git")], { env });
git("init", "-q", "-b", "main");
git("remote", "add", "origin", join(top, "hub.git"));
put(".gitignore", "node_modules\ntmp/\n");
put("scripts/check-codebase-map.mjs", "");
put("scripts/gen-mcp-write-catalog.mjs", "");
put("scripts/check-docs-freshness.mjs", 'import { existsSync } from "node:fs"; if (existsSync("tmp/docs-missing")) { console.log("no doc changed"); process.exit(1); }');
put("node_modules/typescript/bin/tsc", 'if (require("fs").existsSync("tmp/type-error")) { console.log("TS2322"); process.exit(1); }');
copyFileSync("scripts/ship.mjs", join(repo, "scripts/ship.mjs"));
put("src/a.ts", "one\ntwo\nthree\n");
git("add", "-A");
git("commit", "-qm", "start");
git("push", "-q", "origin", "main", "main:staging");
put("tmp/ship.txt", "fix(sales): the list shows the date\n\nWhy, in one line.\n\nCo-Authored-By: Claude <noreply@anthropic.com>\n");

test("stops on main, on a bad title, on a missing doc and on a type error, before anything is pushed", () => {
  put("src/a.ts", "one\ntwo\nTHREE\n");
  assert.match(ship("tmp/ship.txt").stderr, /branch of its own, not on "main"/);
  git("switch", "-qc", "fix/date");
  put("tmp/bad.txt", "changed the date\n");
  assert.match(ship("tmp/bad.txt").stderr, /first line must look like/);
  put("tmp/docs-missing", "");
  assert.match(ship("tmp/ship.txt").stderr, /CI would refuse this:\nno doc changed/);
  rmSync(join(repo, "tmp/docs-missing"));
  put("tmp/type-error", "");
  assert.match(ship("tmp/ship.txt").stderr, /Type errors:\nTS2322/);
  rmSync(join(repo, "tmp/type-error"));
  assert.equal(git("ls-remote", "origin", "fix/date"), "");
  assert.equal(git("rev-list", "--count", "main..HEAD"), "0");
  assert.deepEqual(ghCalls(), []);
});

test("commits, pushes, opens the pull request and merges the branch into staging", () => {
  put("src/new.ts", "new\n");
  put("list of customers.txt", "private\n");
  const r = ship("tmp/ship.txt", "--staging", "--no-wait");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /left out \(not in a code folder\): list of customers\.txt/);
  assert.deepEqual(git("show", "--name-only", "--format=%s", "origin/fix/date").split("\n").filter(Boolean),
    ["fix(sales): the list shows the date", "src/a.ts", "src/new.ts"]);
  const create = ghCalls().at(-1);
  assert.deepEqual(create.args.slice(0, 8), ["pr", "create", "--base", "main", "--head", "fix/date", "--title", "fix(sales): the list shows the date"]);
  assert.equal(create.body, "Why, in one line.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n");
  git("fetch", "-q", "origin");
  assert.equal(git("rev-list", "--count", "origin/main"), "1", "main is not touched");
  assert.equal(git("rev-parse", "origin/staging^2"), git("rev-parse", "HEAD"));
  assert.equal(git("show", "origin/staging:src/a.ts"), "one\ntwo\nTHREE");
  assert.match(ship("--staging", "--no-wait").stdout, /has it already/);
});

test("a conflict with main or staging stops it and names the file", () => {
  const other = git("commit-tree", git("rev-parse", "HEAD^{tree}"), "-p", "origin/staging", "-m", "x");
  assert.ok(other);
  git("switch", "-qc", "elsewhere", "origin/staging");
  put("src/a.ts", "one\ntwo\nfour\n");
  git("commit", "-qam", "on staging");
  git("push", "-q", "origin", "elsewhere:staging");
  git("switch", "-q", "fix/date");
  put("src/a.ts", "one\ntwo\nfive\n");
  const r = ship("tmp/ship.txt", "--staging", "--no-wait");
  assert.match(r.stderr, /staging changed the same lines in:\n {2}src\/a\.ts/);
  assert.equal(git("ls-remote", "origin", "fix/date").split("\t")[0], git("rev-parse", "HEAD"), "the branch itself is pushed");
  git("switch", "-qc", "on-main", "main");
  put("src/a.ts", "one\ntwo\nsix\n");
  git("commit", "-qam", "on main");
  git("push", "-q", "origin", "on-main:main");
  git("switch", "-q", "fix/date");
  assert.match(ship("tmp/ship.txt").stderr, /main changed the same lines in:\n {2}src\/a\.ts/);
});
