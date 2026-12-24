#!/usr/bin/env node
// ---------------------------------------------------------------------------
// worktree.mjs — a worktree ready to work in, in seconds, without a second
// node_modules (44,000 files, 624 MB).
//
//   node scripts/worktree.mjs new fix/slow-list [base]   base: origin/main unless given
//   node scripts/worktree.mjs link [folder] [from]       packages and git hooks for an existing worktree
//   node scripts/worktree.mjs remove <folder>            refuses while anything in it is not saved
//   node scripts/worktree.mjs list                       packages, hooks and open changes of every worktree
//
// node_modules becomes a symlink to a worktree that has exactly the packages of
// this package-lock.json installed. Never a junction: `git worktree remove`
// deletes what is BEHIND a junction (tried 2026-12-25), so the other worktree
// would lose its packages. Same trap: `npm ci` in a linked worktree empties the
// folder behind the link. `npm install` is safe, it replaces the link by a copy.
// ---------------------------------------------------------------------------
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, symlinkSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

// Inside a git hook GIT_DIR points at the repo of the hook, whatever -C says.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
// No optional locks: other sessions work in these folders at the same time.
const git = (dir, ...args) => execFileSync("git", ["--no-optional-locks", "-C", dir, ...args], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
const stop = (why) => { console.error(`[worktree] ${why}`); process.exit(1); };
const same = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase();

const home = dirname(git(process.cwd(), "rev-parse", "--path-format=absolute", "--git-common-dir"));
const all = () => git(home, "worktree", "list", "--porcelain").split(/\n\n/).filter((b) => !/^prunable/m.test(b))
  .map((b) => ({ path: /^worktree (.*)$/m.exec(b)[1], branch: /^branch refs\/heads\/(.*)$/m.exec(b)?.[1] ?? "(no branch)" }));

const stat = (dir) => lstatSync(join(dir, "node_modules"), { throwIfNoEntry: false });
const own = (dir) => !!stat(dir)?.isDirectory();
const linked = (dir) => !!stat(dir)?.isSymbolicLink();
/** Where a linked node_modules really is; null when it is not a link or points nowhere. */
const target = (dir) => { try { return linked(dir) ? dirname(realpathSync(join(dir, "node_modules"))) : null; } catch { return null; } };
const hooks = (dir) => existsSync(join(dir, ".husky", "_", "pre-commit"));

/** Are the packages installed in `from` exactly those `dir`'s package-lock.json asks for? */
function fits(from, dir) {
  const packages = (f) => JSON.parse(readFileSync(f, "utf8")).packages;
  try {
    const have = packages(join(from, "node_modules", ".package-lock.json"));
    return Object.entries(packages(join(dir, "package-lock.json"))).every(([name, want]) =>
      !name || (have[name] ? have[name].version === want.version : !!(want.optional || want.os || want.cpu)));
  } catch { return false; }
}

function link(dir, from) {
  if (!own(dir)) {
    // Claude Code deletes its own .claude/worktrees by itself: never lean on one.
    const donor = from ?? all().map((w) => w.path).find((p) => !/[\\/]\.claude[\\/]/.test(p) && own(p) && fits(p, dir));
    if (!donor) stop(`no worktree has the packages of this package-lock.json installed. Run \`npm install\` in ${dir}; the next worktrees can then link to it.`);
    if (!own(donor) || !fits(donor, dir)) stop(`${donor} does not have the packages of this package-lock.json`);
    if (linked(dir)) unlinkSync(join(dir, "node_modules"));
    try { symlinkSync(join(donor, "node_modules"), join(dir, "node_modules"), "dir"); } catch (e) {
      stop(`no symlink (${e.code}). Windows: Settings > System > For developers > Developer Mode on, then again; or run \`npm install\` in ${dir}`);
    }
    console.log(`[worktree] packages: linked to ${donor} (here \`npm install\` is safe, \`npm ci\` is not)`);
  } else console.log("[worktree] packages: its own copy");
  execFileSync(process.execPath, [join("node_modules", "husky", "bin.js")], { cwd: dir, env });
  if (!hooks(dir)) stop(`no git hooks in ${dir}: a commit there would run no lint, no tests and no secret check`);
  console.log("[worktree] git hooks: in place");
}

function create(branch, base = "origin/main") {
  if (!/^[a-z]+\/[A-Za-z0-9][\w.-]*$/.test(branch ?? "")) stop("give a branch like fix/slow-list");
  const dir = join(dirname(home), `${basename(home)}-worktrees`, branch.split("/")[1]);
  if (base.startsWith("origin/")) git(home, "fetch", "origin", base.slice(7));
  git(home, "worktree", "add", "--no-track", "-b", branch, dir, base);
  console.log(`[worktree] ${dir} on ${branch}, from ${base} ${git(dir, "rev-parse", "--short", "HEAD")}`);
  link(dir);
}

function remove(folder) {
  const w = all().find((x) => folder && same(x.path, folder));
  if (!w) stop("give the folder of a worktree (see: list)");
  if (same(w.path, home)) stop("this is the main checkout");
  const users = all().filter((x) => target(x.path) && same(target(x.path), w.path));
  if (users.length) stop(`its node_modules is used by ${users.map((x) => x.path).join(", ")}. Run \`npm install\` in one of them and \`link <folder> <that one>\` for the others.`);
  const open = git(w.path, "status", "--porcelain", "--ignored").split("\n")
    .filter((l) => l && !/^!! "?(node_modules|dist|tmp|\.husky\/_|\.wrangler)\/?"?$/.test(l) && !/^!! src\/styles\/dark-theme/.test(l));
  if (open.length) stop(`not saved in git:\n  ${open.slice(0, 20).join("\n  ")}`);
  const unpushed = git(w.path, "log", "--oneline", "-20", "HEAD", "--not", "--remotes");
  if (unpushed) stop(`commits that are not on GitHub:\n${unpushed}`);
  if (linked(w.path)) unlinkSync(join(w.path, "node_modules"));
  git(home, "worktree", "remove", w.path);
  console.log(`[worktree] removed ${w.path}; the branch ${w.branch} is kept`);
}

function list() {
  for (const { path, branch } of all()) {
    if (!existsSync(join(path, "package.json"))) { console.log(`${path}  ${branch}\n    folder is empty or damaged`); continue; }
    const t = target(path);
    const pk = own(path) ? "own" : t ? `link to ${t}` : linked(path) ? "LINK TO A FOLDER THAT IS GONE" : "none";
    const ok = pk === "none" || fits(t ?? path, path) ? "" : ", NOT the packages of its package-lock.json";
    const changes = git(path, "status", "--porcelain").split("\n").filter(Boolean).length;
    console.log(`${path}  ${branch}\n    packages: ${pk}${ok} | hooks: ${hooks(path) ? "yes" : "NO"} | open changes: ${changes}`);
  }
}

const [cmd, a, b] = process.argv.slice(2);
if (cmd === "new") create(a, b);
else if (cmd === "link") link(resolve(a ?? git(process.cwd(), "rev-parse", "--show-toplevel")), b && resolve(b));
else if (cmd === "remove") remove(a);
else if (cmd === "list") list();
else stop("new <type/name> [base] | link [folder] [from] | remove <folder> | list");
