// ---------------------------------------------------------------------------
// worktree-script.test.mjs — scripts/worktree.mjs in throw-away repos: a new
// worktree has packages and git hooks, and removing one never costs another
// worktree its packages nor anybody unsaved work.
// ---------------------------------------------------------------------------
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const top = mkdtempSync(join(tmpdir(), "worktree-script-"));
after(() => rmSync(top, { recursive: true, force: true }));
// Windows without Developer Mode refuses symlinks, and the script then stops on purpose.
let skip = false;
try { symlinkSync(top, join(top, "probe"), "dir"); } catch (e) { if (e.code !== "EPERM") throw e; skip = "this Windows account may not make symlinks (Developer Mode is off)"; }
const home = join(top, "erp");
const one = join(top, "erp-worktrees", "one");
const two = join(top, "erp-worktrees", "two");
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_") && k !== "HUSKY"));
const run = (cwd, cmd, ...args) => spawnSync(cmd, args, { cwd, env, encoding: "utf8" });
const git = (cwd, ...args) => { const r = run(cwd, "git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args); assert.equal(r.status, 0, r.stderr); return r.stdout; };
const wt = (...args) => run(home, process.execPath, join(home, "scripts/worktree.mjs"), ...args);

mkdirSync(join(home, "scripts"), { recursive: true });
mkdirSync(join(home, ".husky"));
cpSync("scripts/worktree.mjs", join(home, "scripts/worktree.mjs"));
writeFileSync(join(home, ".husky/pre-commit"), "exit 0\n");
writeFileSync(join(home, ".gitignore"), "node_modules\ntmp/\n*.xlsx\n");
writeFileSync(join(home, "package.json"), "{}\n");
const packages = { "": {}, "node_modules/husky": { version: "9.0.0" }, "node_modules/other-system": { version: "1.0.0", optional: true } };
writeFileSync(join(home, "package-lock.json"), JSON.stringify({ packages }));
cpSync("node_modules/husky", join(home, "node_modules/husky"), { recursive: true });
writeFileSync(join(home, "node_modules/.package-lock.json"), JSON.stringify({ packages: { "node_modules/husky": { version: "9.0.0" } } }));
git(top, "init", "-q", "--bare", "github.git");
git(home, "init", "-q", "-b", "main");
git(home, "add", "-A");
git(home, "commit", "-qm", "start");
git(home, "remote", "add", "origin", join(top, "github.git"));
git(home, "push", "-q", "origin", "main");

test("new: branch from origin/main, linked packages, git hooks", { skip }, () => {
  const r = wt("new", "fix/one");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(lstatSync(join(one, "node_modules")).isSymbolicLink());
  assert.ok(existsSync(join(one, "node_modules/husky/bin.js")));
  assert.ok(existsSync(join(one, ".husky/_/pre-commit")));
  assert.equal(git(one, "branch", "--show-current").trim(), "fix/one");
});

test("remove: refuses unsaved work, ignored files included, then keeps the shared packages", { skip }, () => {
  writeFileSync(join(one, "count.xlsx"), "x");
  assert.match(wt("remove", one).stderr, /not saved in git:\s+!! count\.xlsx/);
  rmSync(join(one, "count.xlsx"));
  writeFileSync(join(one, "new.txt"), "x");
  assert.match(wt("remove", one).stderr, /\?\? new\.txt/);
  git(one, "add", "-A");
  git(one, "commit", "-qm", "only here");
  assert.match(wt("remove", one).stderr, /not on GitHub:\s+\w+ only here/);
  git(one, "push", "-q", "origin", "fix/one");
  const r = wt("remove", one);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!existsSync(one));
  assert.ok(existsSync(join(home, "node_modules/husky/bin.js")), "the packages behind the link are still there");
  assert.match(git(home, "branch", "--list", "fix/one"), /fix\/one/);
});

test("other packages are never linked, and a worktree others link to is not removed", { skip }, () => {
  assert.equal(wt("new", "fix/two").status, 0);
  const lock = readFileSync(join(two, "package-lock.json"), "utf8");
  writeFileSync(join(two, "package-lock.json"), lock.replace("9.0.0", "9.0.1"));
  rmSync(join(two, "node_modules"));
  assert.match(wt("link", two).stderr, /no worktree has the packages/);
  writeFileSync(join(two, "package-lock.json"), lock);
  cpSync(join(home, "node_modules"), join(two, "node_modules"), { recursive: true });
  rmSync(join(home, "node_modules"), { recursive: true });
  assert.equal(wt("link", home).status, 0);
  assert.match(wt("remove", two).stderr, /node_modules is used by .*erp/);
  assert.match(wt("list").stdout, /erp-worktrees.two {2}fix\/two\s+packages: own \| hooks: yes \| open changes: 0/);
});
