// .github/workflows/review-copy.yml runs against the live database in a public
// repository: started by hand only, plan by default, nothing kept, no secret in
// a command. And the one change the --ci path makes to the stored address.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { ciTarget, wranglerErrors } = await import("../scripts/lib/review-ci.mjs");
const wf = readFileSync(".github/workflows/review-copy.yml", "utf8").replace(/\r\n/g, "\n")
  .split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");

test("manual only, plan by default, one run at a time, nothing uploaded", () => {
  const on = wf.slice(wf.indexOf("\non:\n"), wf.indexOf("\npermissions:"));
  assert.match(on, /workflow_dispatch:/);
  assert.doesNotMatch(on, /push:|schedule:|pull_request|workflow_run|repository_dispatch/);
  assert.match(on, /default: plan/);
  assert.match(wf, /group: review-copy\n\s+cancel-in-progress: false/);
  assert.doesNotMatch(wf, /upload-artifact|cache\/save/);
});

test("secrets and inputs reach the script as environment, never inside a command", () => {
  const commands = [...wf.matchAll(/run: \|\n((?: {10}.*\n?)+)/g)].map((m) => m[1]).join("\n");
  assert.ok(commands.includes("setup-review-copy.mjs --ci"));
  assert.doesNotMatch(commands, /\$\{\{/);
  assert.match(wf, /REVIEW_ADMIN_DATABASE_URL: \$\{\{ secrets\.PROD_DATABASE_URL \}\}/);
});

// Put together here: written out whole, the secret scan takes them for real ones.
const address = (user, pass, at) => ["postgresql://", user, ":", pass, "@", at, "/postgres"].join("");

test("a transaction pooler address is moved to the session port only on Supabase's pooler", () => {
  const said = [];
  const write = process.stdout.write;
  process.stdout.write = (t) => (said.push(String(t)), true);
  let moved, refused;
  try {
    moved = ciTarget(`${address("postgres.abcdefproject", "invented-pass-1", "aws-9-nowhere.pooler.supabase.com:6543")}?sslmode=require`);
    try { ciTarget(address("someone", "invented-pass-2", "db.example.test:6543")); } catch (err) { refused = err.message; }
  } finally {
    process.stdout.write = write;
  }
  assert.equal(new URL(moved.url).port, "5432");
  assert.equal(new URL(moved.url).search, "");
  assert.deepEqual(moved.origin, { host: "aws-9-nowhere.pooler.supabase.com", port: "5432", database: "postgres", user: "hookka_review.abcdefproject" });
  assert.match(refused, /transaction pooler/);
  assert.doesNotMatch(refused, /example\.test|invented/);
  for (const value of ["aws-9-nowhere.pooler.supabase.com", "abcdefproject", "invented-pass-1"]) assert.ok(said.join("").includes(`::add-mask::${value}\n`), value);
});

test("of a failed wrangler command only the error lines reach the log", () => {
  const said = wranglerErrors("wrangler hyperdrive create x failed:\nAccount Name  Somebody\n X [ERROR] refused [code: 2008]");
  assert.equal(said, "wrangler hyperdrive create x failed:\n X [ERROR] refused [code: 2008]");
});
