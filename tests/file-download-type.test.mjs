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

const PAGE = "<html><body>ZZTEST</body></html>";

function fakeDb(first) {
  const stmt = (sql) => ({
    bind: () => stmt(sql),
    first: async () => first(sql),
    all: async () => ({ results: [] }),
    run: async () => ({ success: true, meta: {} }),
  });
  return { prepare: stmt, batch: async () => [] };
}

async function serve(routeFile, db, path, env = {}) {
  const { default: routes } = await import(routeFile);
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("userRole", "SUPER_ADMIN");
    c.set("userId", "u-test");
    c.set("orgId", "org-test");
    await next();
  });
  app.route("/", routes);
  const r = await app.request(path, { headers: { "x-worker-token": "t-test" } }, env); return r;
}

const scanRow = (mimeType) =>
  fakeDb((sql) =>
    /FROM scan_queue/.test(sql)
      ? { fileBytesB64: btoa(PAGE), fileKey: null, mimeType, fileName: "zztest" }
      : null,
  );

test("a scan original that a browser would run as a page is served as plain bytes", async () => {
  for (const path of ["/q1/bytes", "/q1/original"]) {
    const res = await serve("../src/api/routes/scan-queue.ts", scanRow("text/html"), path);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Content-Type"), "application/octet-stream");
    assert.match(res.headers.get("Content-Disposition"), /^attachment/);
    assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
  }
});

test("a scanned PDF or photo keeps its type", async () => {
  for (const mime of ["application/pdf", "image/jpeg", "image/heic", "image/avif", "image/bmp"]) {
    const res = await serve("../src/api/routes/scan-queue.ts", scanRow(mime), "/q1/bytes");
    assert.equal(res.headers.get("Content-Type"), mime);
  }
});

async function workerFile(contentType) {
  const db = fakeDb((sql) => {
    if (/worker_tokens/.test(sql)) return { workerId: "w-test", status: "ACTIVE", resignedAt: null };
    if (/FROM file_assets/.test(sql)) {
      return { id: "f1", resourceType: "announcement", filename: "zztest", contentType, sizeBytes: PAGE.length, r2Key: "k" };
    }
    return null;
  });
  const real = globalThis.fetch;
  globalThis.fetch = async (url) =>
    String(url).includes("/object/sign/") ? new Response("no", { status: 500 }) : new Response(PAGE, { status: 200 });
  try {
    return await serve("../src/api/routes/worker.ts", db, "/ann-files/f1/download", {
      SUPABASE_PROJECT_REF: "zztest",
      SUPABASE_SERVICE_KEY: "zztest",
    });
  } finally {
    globalThis.fetch = real;
  }
}

test("the worker portal shows a picture and downloads anything else", async () => {
  const page = await workerFile("text/html");
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("Content-Type"), "application/octet-stream");
  assert.match(page.headers.get("Content-Disposition"), /^attachment/);
  const photo = await workerFile("image/png");
  assert.equal(photo.headers.get("Content-Type"), "image/png");
  assert.match(photo.headers.get("Content-Disposition"), /^inline/);
});

test("an AVIF, BMP or TIFF upload is refused by name, in plain words", async () => {
  const { storeUploadedFile } = await import("../src/api/routes/files.ts");
  const c = { env: { SUPABASE_PROJECT_REF: "zztest", SUPABASE_SERVICE_KEY: "zztest" } };
  for (const [type, name] of [["image/avif", "AVIF"], ["image/bmp", "BMP"], ["image/x-ms-bmp", "BMP"], ["image/tiff", "TIFF"]]) {
    const file = new File([PAGE], "zztest", { type });
    const out = await storeUploadedFile(c, { file, resourceType: "zz", resourceId: "zz" });
    assert.equal(out.status, 400);
    assert.equal(out.error, `${name} pictures cannot be uploaded. Save it as JPG or PNG and upload it again.`);
  }
});
