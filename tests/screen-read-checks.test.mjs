// Planning, quality, service, BOM-template and finished-unit reads ask for a
// right that opens a screen using them. Real routes over SQLite. Made-up data.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}
const load = async (p) => (await import(pathToFileURL(resolve(process.cwd(), `src/api/routes/${p}.ts`)).href)).default;

const READS = {
  "bom-master-templates": ["/", "/x"],
  "planning-schedule": ["/schedule/framing", "/capacity-audit", "/late-risk", "/schedule/fabric-cutting"],
  scheduling: ["/", "/capacity"],
  "production-leadtimes": ["/", "/history"],
  "qc-inspections": ["/", "/x"],
  "qc-templates": ["/", "/x"],
  "qc-pending": ["/"],
  "service-orders": ["/", "/x"],
  "fg-units": ["/"],
  mrp: ["/", "/runs", "/runs/x"],
  mdm: ["/review-queue"],
};

test("a sign-in with none of the rights is refused in words", async () => {
  const none = { prepare: () => ({ bind() { return this; }, first: async () => null, all: async () => ({ results: [] }), run: async () => ({}) }) };
  for (const [file, paths] of Object.entries(READS)) {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("DB", none);
      c.set("userRole", "ZZ_NOBODY");
      c.set("userId", "u1");
      await next();
    });
    app.route("/", await load(file));
    for (const p of paths) {
      const res = await app.request(p, {}, {});
      assert.equal(res.status, 403, `${file} ${p}`);
      const body = await res.json();
      assert.ok(body.error, `${file} ${p}`);
    }
  }
});
