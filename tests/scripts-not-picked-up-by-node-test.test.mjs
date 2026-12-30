// A bare `node --test` runs every file named like a test, wherever it is. The scripts in scripts/ sign in to sites and
// write to databases, so none may be named that way, and the ON_HOLD check needs to be told where to go.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

const LIKE_A_TEST = /(^|\/)(test|test-[^/]*|[^/]*[._-]test)\.[cm]?[jt]s$|(^|\/)test\/[^/]*\.[cm]?[jt]s$/;

test("no file under scripts/ is named like a test", () => {
  const found = readdirSync("scripts", { recursive: true }).map((f) => String(f).replaceAll("\\", "/")).filter((f) => LIKE_A_TEST.test(f));
  assert.deepEqual(found, []);
});

test("the ON_HOLD check asks for an address, an e-mail and a password before it asks any site anything", () => {
  const script = "scripts/smoke-onhold-cascade.ts";
  assert.ok(existsSync(script));
  const noNetwork = "data:text/javascript,globalThis.fetch=async()=>{console.log('FETCHED');throw new Error('no network')}";
  const given = { BASE_URL: "http://localhost:1", ADMIN_EMAIL: "someone@example.test", ADMIN_PASSWORD: "made-up" };
  const run = (env) => spawnSync(process.execPath, ["--import", "tsx", "--import", noNetwork, script], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
  for (const missing of Object.keys(given)) {
    const r = run({ ...given, [missing]: "" });
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(r.stdout, /FETCHED/, missing);
    assert.match(r.stderr, new RegExp(missing));
  }
  assert.match(run(given).stdout, /FETCHED/);
});
