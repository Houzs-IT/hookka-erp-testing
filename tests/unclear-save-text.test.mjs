// A save with no clear answer may already be on the server (BUG-2026-12-25-970).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve, join } from "node:path";
import { readFileSync, readdirSync } from "node:fs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles it on Node 22+.
}

const load = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { humanizeError, isUnclearSave, UNCLEAR_SAVE, SAVED_NOT_CONFIRMED } = await load("src/lib/humanize-error.ts");
const { verifiedSave } = await load("src/lib/verified-save.ts");

test("isUnclearSave: no reply or an unreadable 2xx/5xx is unclear; a readable refusal is an answer", () => {
  for (const [status, bodyRead, want] of [
    [0, false, true],
    [502, false, true],
    [200, false, true],
    [502, true, false],
    [409, true, false],
    [400, false, false],
  ]) {
    assert.equal(isUnclearSave(status, bodyRead), want, `${status}/${bodyRead}`);
  }
});

test("the sentence reaches the screen unchanged", () => {
  assert.equal(humanizeError({ status: 0, message: UNCLEAR_SAVE }, "x"), UNCLEAR_SAVE);
});

async function withFetch(stub, run) {
  const real = globalThis.fetch;
  const warn = console.warn;
  globalThis.fetch = stub;
  console.warn = () => {};
  try {
    return await run();
  } finally {
    globalThis.fetch = real;
    console.warn = warn;
  }
}

const save = (readback) => verifiedSave({ endpoint: "/api/x/1", method: "PUT", body: {}, readback, expect: {} });

test("verifiedSave: a dropped save says it may already be saved", async () => {
  const r = await withFetch(
    () => Promise.reject(new TypeError("Failed to fetch")),
    () => save(async () => ({})),
  );
  assert.equal(r.reason, "network");
  assert.equal(r.details, UNCLEAR_SAVE);
});

test("verifiedSave: a written row that cannot be read back says saved", async () => {
  const r = await withFetch(
    async () => new Response("{}", { status: 200 }),
    () => save(async () => { throw new Error("boom"); }),
  );
  assert.equal(r.reason, "network");
  assert.equal(r.details, SAVED_NOT_CONFIRMED);
});

test("fetchJson waits 30 s for a save and 15 s for a read", () => {
  assert.match(readFileSync("src/lib/fetch-json.ts", "utf8"), /isWrite \? apiTimeoutMs\([^\n]+\) : 15_000/);
});

test("no page puts a 'failed:' prefix in front of these details", () => {
  const walk = (d) =>
    readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(d, e.name)) : /\.tsx?$/.test(e.name) ? [join(d, e.name)] : [],
    );
  const hits = walk("src/pages").filter((f) => /failed[^`\n]*: \$\{result\.details\}/i.test(readFileSync(f, "utf8")));
  assert.deepEqual(hits, []);
});
