#!/usr/bin/env node
// ---------------------------------------------------------------------------
// ship.mjs — from "it works here" to an open pull request, in one command.
//
//   node scripts/ship.mjs tmp/ship.txt             repair, check, commit, push, open the PR
//   node scripts/ship.mjs tmp/ship.txt --staging   and put the branch on the test site
//   node scripts/ship.mjs --staging                only the test site (all is committed and pushed)
//
// tmp/ship.txt is the commit message: first line = title of the PR, rest = its
// text. Run it again after a stop or for a second commit; an open PR is updated.
// It never merges into main, never forces a push and never skips a hook.
// ---------------------------------------------------------------------------
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TEST_SITE = "https://staging.hookka-erp-testing.pages.dev/api/health";
const CODE = /^(src|tests|docs|scripts|tasks|functions|public|migrations[\w-]*|agent-heartbeat-worker|\.github|\.husky)\//;
const TITLE = /^(feat|fix|perf|docs|chore|ci|test|refactor|build|security)(\([^)]+\))?!?: \S/;

const args = process.argv.slice(2);
const named = args.find((a) => !a.startsWith("--"));
const messageFile = named && resolve(named);
const toStaging = args.includes("--staging");

process.chdir(fileURLToPath(new URL("..", import.meta.url)));

const stop = (why) => { console.error(`\nship: STOPPED. ${why}`); process.exit(1); };
function run(cmd, a, { show = false, input } = {}) {
  const r = spawnSync(cmd, a, { encoding: "utf8", input, maxBuffer: 1 << 28, stdio: show ? "inherit" : "pipe" });
  if (r.error) stop(`${cmd} does not start: ${r.error.message}`);
  return { ok: r.status === 0, status: r.status, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}
const git = (...a) => run("git", a);
const node = (...a) => run(process.execPath, a);
// SHIP_GH: tests/ship.test.mjs answers in place of GitHub.
const gh = (a, input) => process.env.SHIP_GH ? run(process.execPath, [process.env.SHIP_GH, ...a], { input }) : run("gh", a, { input });
const must = (r, why) => (r.ok ? r.out : stop([why, r.out, r.err].filter(Boolean).join("\n")));
const lines = (s) => s.split("\n").filter(Boolean);
/** The tree of a merge made without touching any folder, or the files that conflict. */
function mergeTree(into, from) {
  const r = git("merge-tree", "--write-tree", "--name-only", "--no-messages", into, from);
  if (r.status > 1) stop(`git merge-tree: ${r.err}`);
  const [tree, ...conflicts] = lines(r.out);
  return { tree, conflicts };
}

const branch = git("branch", "--show-current").out;
if (!branch || branch === "main" || branch === "staging") stop(`Work on a branch of its own, not on "${branch || "no branch"}".`);
if (!messageFile && !toStaging) stop('Usage: node scripts/ship.mjs <file with the commit message> [--staging]');
must(git("fetch", "-q", "origin", "main", "staging"), "Could not fetch from GitHub.");

if (messageFile) {
  const message = readFileSync(messageFile, "utf8").replace(/\r\n/g, "\n").trim();
  const [title, ...rest] = message.split("\n");
  if (!TITLE.test(title)) stop(`The first line must look like "fix(delivery): what changed". It is: ${title}`);

  const staged = lines(git("diff", "--cached", "--name-only").out);
  const unstaged = lines(git("diff", "--name-only").out);
  if (staged.length && unstaged.length) stop("Some changes are staged and some are not. Stage all of them or none.");

  if (staged.length || unstaged.length || lines(git("ls-files", "--others", "--exclude-standard").out).some((f) => CODE.test(f))) {
    console.log("- line numbers in docs, connector catalog");
    must(node("scripts/check-codebase-map.mjs", "--fix"), "check-codebase-map --fix failed.");
    must(node("scripts/check-codebase-map.mjs"), "docs/CODEBASE-MAP.md names something that is gone.");
    must(node("scripts/gen-mcp-write-catalog.mjs"), "The connector catalog could not be generated.");
    git("checkout", "-q", "HEAD", "--", "docs/API.md"); // main's robot owns it

    const fresh = lines(git("ls-files", "--others", "--exclude-standard").out);
    must(git("add", "-u"), "git add failed.");
    const mine = fresh.filter((f) => CODE.test(f));
    if (mine.length) must(git("add", "--", ...mine), "git add failed.");
    const left = fresh.filter((f) => !CODE.test(f));
    if (left.length) console.log(`  new files left out (not in a code folder): ${left.join(", ")}`);
    console.log(git("diff", "--cached", "--stat").out);

    // On a commit that is only written, not made: a missing doc shows now, not after the test run.
    const trial = must(git("commit-tree", must(git("write-tree"), "git write-tree failed."), "-p", "HEAD", "-F", messageFile), "git commit-tree failed.");
    console.log("- docs check");
    must(node("scripts/check-docs-freshness.mjs", "--base", "origin/main", "--head", trial), "CI would refuse this:");

    if (lines(git("diff", "--cached", "--name-only").out).some((f) => /^(src\/|tsconfig|package)/.test(f))) {
      console.log("- typecheck");
      must(node("--max-old-space-size=4096", "node_modules/typescript/bin/tsc", "-p", "tsconfig.app.json", "--noEmit"), "Type errors:");
    }
    console.log("- commit (the hook runs lint, all tests and the secret check)");
    if (!run("git", ["commit", "-F", messageFile], { show: true }).ok) stop("The commit was refused, see above. Nothing was pushed.");
  }

  if (git("rev-list", "--count", "origin/main..HEAD").out === "0") stop("There is nothing to ship.");
  // GitHub runs no checks on a pull request that conflicts with main.
  const { conflicts } = mergeTree("origin/main", "HEAD");
  if (conflicts.length) stop(`main changed the same lines in:\n  ${conflicts.join("\n  ")}\nRun "git merge origin/main", solve them (generated files: take either side), commit, then run this again.`);

  console.log("- push");
  must(git("push", "-q", "-u", "origin", `HEAD:refs/heads/${branch}`), "The push was refused.");
  const open = gh(["pr", "list", "--head", branch, "--state", "open", "--json", "url", "--jq", ".[].url"]);
  if (must(open, "gh could not list pull requests.")) console.log(`- updated: ${open.out}`);
  else {
    const claude = /^Co-Authored-By: Claude/im.test(message);
    const body = rest.filter((l) => !/^Co-Authored-By:/i.test(l)).join("\n").trim() + (claude ? "\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n" : "\n");
    console.log(`- opened: ${must(gh(["pr", "create", "--base", "main", "--head", branch, "--title", title, "--body-file", "-"], body), "The pull request was not opened.")}`);
  }
}

if (toStaging) {
  if (git("status", "--porcelain", "--untracked-files=no").out) stop("There are changes that are not committed.");
  const head = git("rev-parse", "HEAD").out;
  if (git("rev-parse", "-q", "--verify", `refs/remotes/origin/${branch}`).out !== head) stop("This branch is not pushed yet.");
  let sha = "";
  for (let attempt = 1; !sha; attempt++) {
    must(git("fetch", "-q", "origin", "staging"), "Could not fetch staging.");
    if (git("merge-base", "--is-ancestor", head, "origin/staging").ok) { console.log("- the test site has it already"); process.exit(0); }
    const { tree, conflicts } = mergeTree("origin/staging", head);
    if (conflicts.length) stop(`staging changed the same lines in:\n  ${conflicts.join("\n  ")}\nDo this merge by hand in the staging worktree. The pull request is not affected.`);
    const merge = must(git("commit-tree", tree, "-p", "origin/staging", "-p", head, "-m", `Merge ${branch} into staging`), "git commit-tree failed.");
    if (git("push", "-q", "origin", `${merge}:refs/heads/staging`).ok) sha = merge;
    else if (attempt === 3) stop("staging moved three times while pushing; try again.");
  }
  console.log(`- staging is ${sha.slice(0, 9)}, a clean merge that no test has seen; the test site builds it now`);
  if (!args.includes("--no-wait")) {
    const t0 = Date.now();
    while (Date.now() - t0 < 6 * 60_000) {
      await new Promise((r) => setTimeout(r, 10_000));
      const commit = await fetch(TEST_SITE, { signal: AbortSignal.timeout(8000) }).then((r) => r.json()).then((j) => j.commit).catch(() => "");
      if (commit === sha) { console.log(`- the test site shows it after ${Math.round((Date.now() - t0) / 1000)} s`); process.exit(0); }
    }
    stop("The test site does not show it after 6 minutes. Look at the staging run: gh run list --branch staging");
  }
}
