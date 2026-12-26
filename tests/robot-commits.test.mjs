// ---------------------------------------------------------------------------
// robot-commits.test.mjs — two workflows committed to main after almost every
// merge (64 of 150 commits on 2026-12-25): the bundle sizes, and docs/API.md
// when only line numbers had moved. Every one of them put main ahead of the
// branch that was about to be merged.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stemOf } from "../scripts/check-bundle-size.mjs";

/** A throw-away folder with one script of this repo and the files it reads. */
function sandbox(script, files) {
  const dir = mkdtempSync(join(tmpdir(), "robot-commits-"));
  const put = (f, s) => { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), s); };
  put(script, "");
  copyFileSync(script, join(dir, script));
  for (const [f, s] of Object.entries(files)) put(f, s);
  const run = (...args) => spawnSync(process.execPath, [join(dir, script), ...args], { encoding: "utf8" });
  return { dir, put, run, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a hash with a dash in it does not change the name of the chunk", () => {
  const want = {
    "payments-D-wAobF3.js": "payments",
    "schemas--WjErIoQ.js": "schemas",
    "tpl-kit---HoV9W8.js": "tpl-kit",
    "POD-dialog-QP-ltr3-.js": "POD-dialog",
    "parts-DpoF5ZYc2.js": "parts",
    "react-dom-t35I75rJ.js": "react-dom",
    "sw.js": "sw",
  };
  for (const [file, stem] of Object.entries(want)) assert.equal(stemOf(file), stem, file);
});

test("bundle sizes: nothing to compare is no failure, growth over 5% is", () => {
  const s = sandbox("scripts/check-bundle-size.mjs", {
    "dist/index.html": '<script type="module" crossorigin src="/assets/index-AAAAAAAA.js"></script>',
    "dist/assets/index-AAAAAAAA.js": 'import("./page-AAAAAAAA.js")',
    "dist/assets/page-AAAAAAAA.js": "x".repeat(1000),
  });
  try {
    const first = s.run();
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /No sizes of main to compare with yet/);
    assert.equal(s.run("--write-baseline").status, 0);
    assert.equal(s.run().status, 0);
    s.put("dist/assets/page-AAAAAAAA.js", "x".repeat(1051));
    const grown = s.run();
    assert.equal(grown.status, 1);
    assert.match(grown.stderr, /page: .*\(\+5\.1%\)/);
  } finally { s.done(); }
});

test("API.md: a moved line is not stale, a new route is", () => {
  const route = 'import { Hono } from "hono";\nconst app = new Hono();\napp.get("/", (c) => c.json({}));\nexport default app;\n';
  const s = sandbox("scripts/gen-api-docs.mjs", {
    "docs/API.md": "",
    "src/api/lib/auth-middleware.ts": 'const PUBLIC_PATHS = new Set([\n  "/api/login",\n]);\nconst PUBLIC_PREFIXES = [\n  "/api/public/",\n];\n',
    "src/api/routes/things.ts": route,
    "src/api/worker.ts": 'import things from "./routes/things";\napp.use("/api/*", authMiddleware);\napp.route("/api/things", things);\n',
  });
  try {
    const made = s.run();
    assert.equal(made.status, 0, made.stderr);
    assert.match(readFileSync(join(s.dir, "docs/API.md"), "utf8"), /`GET \/` <sub>:3<\/sub>/);
    s.put("src/api/routes/things.ts", `// one more line\n${route}`);
    assert.equal(s.run("--check").status, 0, "only the line number moved");
    s.put("src/api/routes/things.ts", route.replace("export", 'app.post("/", (c) => c.json({}));\nexport'));
    assert.equal(s.run("--check").status, 1, "a new route must be written down");
  } finally { s.done(); }
});

test("no workflow commits bundle sizes, and API.md is committed only when it is stale", () => {
  assert.ok(!existsSync(".github/workflows/refresh-bundle-baseline.yml"));
  assert.match(readFileSync(".gitignore", "utf8"), /^\.bundle-baseline\.json\r?$/m);
  const docs = readFileSync(".github/workflows/docs-freshness.yml", "utf8");
  assert.ok(docs.indexOf("gen-api-docs.mjs --check") > 0 && docs.indexOf("gen-api-docs.mjs --check") < docs.indexOf("git commit"));
  assert.match(readFileSync(".github/workflows/deploy.yml", "utf8"), /key: bundle-sizes-\$\{\{ github\.run_id \}\}/);
});
