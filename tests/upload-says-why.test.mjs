// A file whose name the store refuses answered 500 "upload failed", and the
// error log kept those two words only.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles the .ts import without a loader.
}
const { storeUploadedFile } = await import("../src/api/routes/files.ts");
const { default: cncTemplates } = await import("../src/api/routes/cnc-templates.ts");
const { timingMiddleware } = await import("../src/api/lib/observability.ts");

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

// The object keys one CNC upload writes to the store.
async function cncKeys(path, fields) {
  const keys = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init?.method === "POST") keys.push(decodeURIComponent(String(url).split("/object/hookka-files/")[1] ?? ""));
    return new Response("{}", { status: 200 });
  };
  const stmt = {
    bind: () => stmt,
    first: async () => null,
    all: async () => ({ results: [] }),
    run: async () => ({ success: true, meta: {} }),
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("userRole", "ADMIN");
    c.set("orgId", "org-test");
    c.set("DB", { prepare: () => stmt, batch: async () => [] });
    await next();
  });
  app.route("/", cncTemplates);
  const body = new FormData();
  for (const [name, value] of fields) body.append(name, value);
  try {
    await app.request(path, { method: "POST", body }, { SUPABASE_PROJECT_REF: "zztest", SUPABASE_SERVICE_KEY: "zztest" });
    return keys;
  } finally {
    globalThis.fetch = realFetch;
  }
}

const cut = (name) => new File(["zz"], name);
const create = (code) => cncKeys("/", [["productCode", code], ["displayName", "ZZ PART"], ["dgt", cut("zz.dgt")]]);
const bulk = (code) => cncKeys("/import", [["productCode", code], ["files", cut("ZZ PART.dgt")]]);

test("two product codes that differ only before a slash do not share a CNC key", async () => {
  for (const send of [create, bulk]) {
    const [one] = await send("ZZA/1");
    const [two] = await send("ZZB/1");
    assert.equal(one, "cnc-templates/ZZA=2f=1/ZZ PART.dgt");
    assert.equal(two, "cnc-templates/ZZB=2f=1/ZZ PART.dgt");
    assert.deepEqual(await send("ZZ-100(A)"), ["cnc-templates/ZZ-100(A)/ZZ PART.dgt"]);
  }
});

test("an import with no product code keeps its key", async () => {
  assert.deepEqual(await cncKeys("/import", [["files", cut("ZZ PART.dgt")]]), ["cnc-templates//ZZ PART.dgt"]);
});

test("the store's too-large refusal reaches the error log", async () => {
  const written = [];
  const c = {
    req: { url: "https://zz/zz", method: "POST", header: () => undefined },
    res: new Response("{}", { status: 413 }),
    env: { ENVIRONMENT: "production", ERP_METRICS: { writeDataPoint: (d) => written.push(d) } },
    error: new Error("upload failed: file store 413 Payload too large"),
    var: {},
    set() {},
    get() {},
  };
  await timingMiddleware(c, async () => {});
  assert.equal(written.find((d) => d.blobs[0] === "req").blobs[5], "upload failed: file store 413 Payload too large");
});
