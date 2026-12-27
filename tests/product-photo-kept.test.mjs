// Every product photo took 0.8 s each time it was shown: its address was a new
// temporary one on every request, so no browser could keep the picture.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { Hono } from "hono";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { default: files, KEPT_PICTURE } = await import("../src/api/routes/files.ts");
const { productPicture } = await import("../src/lib/product-picture.ts");

async function show(resourceType, contentType, role = "SUPER_ADMIN") {
  const DB = { prepare: () => ({ bind() { return this; }, first: async () => ({ id: "f1", resourceType, contentType, filename: "a.jpg", sizeBytes: 3, r2Key: "k" }), all: async () => ({ results: [] }) }) };
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("DB", DB); c.set("orgId", "hookka"); c.set("userId", "u1"); if (role) c.set("userRole", role); await next(); });
  app.route("/api/files", files);
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response("abc", { headers: { "Content-Length": "3" } });
  try {
    return await app.request(productPicture("f1"), {}, { SUPABASE_PROJECT_REF: "x", SUPABASE_SERVICE_KEY: "y" });
  } finally { globalThis.fetch = real; }
}

test("a product photo may stay in the browser", async () => {
  for (const type of ["modular", "PRODUCT"]) {
    const r = await show(type, "image/jpeg");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("Cache-Control"), KEPT_PICTURE);
  }
});

test("no other file does: documents, bills, people", async () => {
  for (const [type, mime] of [["PRODUCT", "application/pdf"], ["SO", "image/jpeg"], ["employee", "image/png"], ["PRODUCT", "image/svg+xml"]]) {
    const r = await show(type, mime);
    assert.equal(r.headers.get("Cache-Control"), null, `${type} ${mime}`);
  }
});

test("without the right to see products there is no photo and nothing to keep", async () => {
  const r = await show("modular", "image/jpeg", null);
  assert.ok([401, 403].includes(r.status), String(r.status));
  assert.equal(r.headers.get("Cache-Control"), null);
});

test("the no-cache rule for all of /api lets exactly this answer through", () => {
  const src = readFileSync("src/api/worker.ts", "utf8");
  assert.match(src, /c\.res\.status === 200 && c\.res\.headers\.get\("Cache-Control"\) === KEPT_PICTURE/);
});
