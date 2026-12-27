// A page that reads names out of a list asks for names, not for the whole thing.
// The real BOM handler. Made-up data.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { sqliteD1, needsSqlite } from "./_sqlite-d1.mjs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}

const DDL = `CREATE TABLE bom_templates (id TEXT, productCode TEXT, baseModel TEXT, category TEXT, l1Processes TEXT, l1Materials TEXT,
  wipComponents TEXT, version TEXT, versionStatus TEXT, effectiveFrom TEXT, effectiveTo TEXT, changeLog TEXT);`;
const ROWS = {
  bom_templates: [
    { id: "b2", productCode: "Z-1", baseModel: null, category: null, l1Processes: "[]", l1Materials: "[]", wipComponents: '[{"name":"x"}]', version: "v1", versionStatus: null, effectiveFrom: null, effectiveTo: null, changeLog: "long" },
    { id: "b1", productCode: "A-1", baseModel: "A", category: "SOFA", l1Processes: "[]", l1Materials: "[]", wipComponents: "[]", version: "v1", versionStatus: "ACTIVE", effectiveFrom: null, effectiveTo: null, changeLog: null },
  ],
};

test("the BOM list by names: same products, same order, no tree", needsSqlite, async () => {
  const d = sqliteD1(DDL, ROWS);
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", d.DB);
    c.set("userRole", "SUPER_ADMIN");
    c.set("userId", "u");
    c.set("orgId", "hookka");
    await next();
  });
  app.route("/", (await import(pathToFileURL(resolve("src/api/routes/bom.ts")).href)).default);
  const get = async (p) => (await (await app.request(p, {}, {}, { waitUntil() {}, passThroughOnException() {} })).json()).data;
  const names = await get("/templates?view=names");
  const keep = ({ id, productCode, baseModel, category, versionStatus }) => ({ id, productCode, baseModel, category, versionStatus });
  assert.deepEqual(names, (await get("/templates")).map(keep));
  assert.equal(names.length, 2);
  assert.equal(names[0].wipComponents, undefined);
});

test("no page downloads all three stock lists or every BOM tree for a drop-down", () => {
  const src = (f) => readFileSync(f, "utf8");
  for (const f of ["src/pages/procurement/index.tsx", "src/pages/procurement/pi/create.tsx"]) {
    assert.match(src(f), /"\/api\/inventory\?buckets=rawMaterials"/, f);
    assert.doesNotMatch(src(f), />\("\/api\/inventory"\)/, f);
  }
  assert.match(src("src/pages/products/index.tsx"), /"\/api\/bom\/templates\?view=names"/);
  assert.match(src("src/pages/production/components/CreateStockPODialog.tsx"), /Showing first \{options\.length\} of \{total\}/);
});
