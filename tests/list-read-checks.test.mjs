// The stock, product and service lists ask for read access, and every role that
// opens a screen using them still gets through. The real handlers. Made-up data.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";
import { sqliteD1, needsSqlite } from "./_sqlite-d1.mjs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}
const imp = async (p) => (await import(pathToFileURL(resolve(process.cwd(), p)).href)).default;
const R = "src/api/routes/";
const LISTS = {
  warehouse: ["/", "/movements", "/x/details", "/x"],
  bom: ["/", "/templates", "/templates/x", "/x"],
  inventory: ["/"],
  "production-orders": ["/", "/overdue-counts", "/historical-wips", "/historical-fgs"],
  products: ["/", "/x"],
  "raw-materials": ["/", "/x", "/x/used-in"],
  "service-cases": ["/", "/x"],
};
const DDL = `
CREATE TABLE roles (id TEXT, name TEXT);
CREATE TABLE permissions (id TEXT, resource TEXT, action TEXT);
CREATE TABLE role_permissions (roleId TEXT, permissionId TEXT);
`;

async function status(file, role, path) {
  const d = sqliteD1(DDL);
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", d.DB);
    c.set("userRole", role);
    c.set("userId", "u");
    c.set("orgId", "hookka");
    await next();
  });
  app.route("/", await imp(`${R}${file}.ts`));
  app.onError((_e, c) => c.text("past the check", 500));
  return (await app.request(path, {}, {}, { waitUntil() {}, passThroughOnException() {} })).status;
}

test("an account with no read right is refused every list", needsSqlite, async () => {
  for (const [file, paths] of Object.entries(LISTS)) {
    for (const path of paths) assert.equal(await status(file, "ZZ_NOTHING", path), 403, `${file}${path}`);
  }
});

test("the roles that use the screens are let through", needsSqlite, async () => {
  const users = { SALES: Object.keys(LISTS).filter((f) => f !== "raw-materials"), OFFICE: Object.keys(LISTS), QA: ["inventory", "production-orders", "products", "raw-materials", "service-cases"], R_AND_D: ["bom", "production-orders", "products", "raw-materials", "service-cases", "inventory"] };
  for (const [role, files] of Object.entries(users)) {
    for (const file of files) assert.notEqual(await status(file, role, "/"), 403, `${role} ${file}`);
  }
});
