// A file whose name the store refuses answered 500 "upload failed", and the
// error log kept those two words only.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles the .ts import without a loader.
}
const { storeUploadedFile } = await import("../src/api/routes/files.ts");

// supabase/storage src/storage/limits.ts, isValidKey.
const STORE_TAKES = /^[A-Za-z0-9_/!.*'() &$=@;:+,?-]*$/;
const PDF = "%PDF-1.4 zztest zztest";

function refusal(statusCode, error) {
  return new Response(JSON.stringify({ statusCode: String(statusCode), error, message: error }), { status: 400 });
}

async function upload(name, answer, insert) {
  const rows = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init?.method !== "POST") return new Response("{}", { status: 200 });
    const key = decodeURIComponent(String(url).split("/object/hookka-files/")[1] ?? "");
    if (answer) return answer();
    return STORE_TAKES.test(key) ? new Response("{}", { status: 200 }) : refusal(400, "InvalidKey");
  };
  const stmt = (sql) => ({
    bind: (...args) => ({
      ...stmt(sql),
      run: async () => {
        if (/INSERT INTO file_assets/.test(sql)) {
          if (insert) insert();
          rows.push(args);
        }
        return { success: true, meta: {} };
      },
    }),
    first: async () => null,
    all: async () => ({ results: [] }),
    run: async () => ({ success: true, meta: {} }),
  });
  const db = { prepare: stmt, batch: async () => [] };
  const values = { orgId: "org-test", userId: "u-test" };
  const c = {
    env: { SUPABASE_PROJECT_REF: "zztest", SUPABASE_SERVICE_KEY: "zztest" },
    var: { DB: db },
    get: (k) => values[k],
    req: { header: () => undefined, path: "/zz", method: "POST", url: "http://zz/zz" },
  };
  try {
    const file = new File([PDF], name, { type: "application/pdf" });
    const out = await storeUploadedFile(c, { file, resourceType: "zz", resourceId: "zz" });
    return { out, rows, logged: c.error?.message };
  } finally {
    globalThis.fetch = realFetch;
  }
}

test("a name the store would refuse is uploaded, and the record keeps the real name", async () => {
  for (const name of ["发票.pdf", "Screenshot at 5.08.00\u202fPM.pdf", "bill #12 [copy] 100%~.pdf", `${"长".repeat(200)}.pdf`]) {
    const { out, rows } = await upload(name);
    assert.equal(out.ok, true, name);
    assert.equal(out.data.filename, name);
    assert.ok(STORE_TAKES.test(out.data.r2Key), out.data.r2Key);
    assert.ok(out.data.r2Key.endsWith(".pdf"));
    assert.equal(rows.length, 1);
  }
});

test("a name the store already takes keeps its key", async () => {
  const { out } = await upload("Billing Invoice - Google Docs (1).pdf");
  assert.ok(out.data.r2Key.endsWith("-Billing Invoice - Google Docs (1).pdf"), out.data.r2Key);
});

test("each failure says what to do and leaves its real reason for the error log", async () => {
  const cases = [
    [() => refusal(413, "Payload too large"), 413, /larger than the file store accepts/, "upload failed: file store 413 Payload too large"],
    [() => refusal(503, "ServiceUnavailable"), 503, /busy.*upload it again/, "upload failed: file store 503 ServiceUnavailable"],
    [() => new Response("", { status: 429 }), 503, /busy/, "upload failed: file store 429 "],
    [() => refusal(403, "Unauthorized"), 500, /tell IT/, "upload failed: file store 403 Unauthorized"],
    [() => { throw new TypeError("Network connection lost."); }, 503, /did not answer/, "upload failed: Network connection lost."],
  ];
  for (const [answer, status, words, reason] of cases) {
    const { out, logged } = await upload("zz.pdf", answer);
    assert.equal(out.status, status);
    assert.match(out.error, words);
    assert.equal(logged, reason);
  }
  const { out, logged } = await upload("zz.pdf", undefined, () => { throw new Error("zz db away"); });
  assert.equal(out.status, 500);
  assert.match(out.error, /could not be saved to the record/);
  assert.equal(logged, "upload failed: database: zz db away");
});
