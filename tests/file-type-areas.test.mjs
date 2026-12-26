// Every file type belongs to an area; reading needs that area and a type nobody
// mapped is refused. The real handler over SQLite. Made-up data only.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readdirSync, readFileSync } from "node:fs";
import { Hono } from "hono";
import { sqliteD1, needsSqlite } from "./_sqlite-d1.mjs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}
const imp = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { default: files } = await imp("src/api/routes/files.ts");
const { fileAreas } = await imp("src/api/lib/file-areas.ts");

const DDL = `
CREATE TABLE file_assets (id TEXT, resourceType TEXT, resourceId TEXT, filename TEXT, contentType TEXT, sizeBytes INTEGER, r2Key TEXT, uploadedBy TEXT, uploadedAt TEXT, orgId TEXT);
CREATE TABLE roles (id TEXT, name TEXT);
CREATE TABLE permissions (id TEXT, resource TEXT, action TEXT);
CREATE TABLE role_permissions (roleId TEXT, permissionId TEXT);
`;
function app(role) {
  const row = (id, resourceType) => ({ id, resourceType, resourceId: "x", filename: id, orgId: "hookka" });
  const d = sqliteD1(DDL, { file_assets: [row("pv", "payment_voucher"), row("so", "SO"), row("odd", "ZZ_ODD")] });
  d.insert("roles", { id: "r", name: "ZZ_STORE" });
  d.insert("permissions", { id: "p", resource: "sales-orders", action: "read" });
  d.insert("role_permissions", { roleId: "r", permissionId: "p" });
  const a = new Hono();
  a.use("*", async (c, next) => {
    c.set("DB", d.DB);
    c.set("userRole", role);
    c.set("userId", "u");
    c.set("orgId", "hookka");
    await next();
  });
  a.route("/", files);
  return (path, init) => a.request(path, init, { SUPABASE_PROJECT_REF: "x", SUPABASE_SERVICE_KEY: "x" });
}

test("a reader sees only the files of areas they may read", needsSqlite, async () => {
  const get = app("ZZ_STORE");
  assert.equal((await get("/?resourceType=SO")).status, 200);
  assert.equal((await get("/so")).status, 200);
  for (const path of ["/?resourceType=payment_voucher", "/pv", "/pv/download", "/pv/stream", "/?resourceType=ZZ_ODD", "/odd"]) {
    assert.equal((await get(path)).status, 403, path);
  }
  const all = await (await get("/")).json();
  assert.deepEqual(all.data.map((r) => r.id), ["so"]);
});

test("a type nobody mapped cannot be uploaded, by anyone", needsSqlite, async () => {
  const form = new FormData();
  form.append("file", new File(["x"], "a.pdf", { type: "application/pdf" }));
  form.append("resourceType", "ZZ_ODD");
  form.append("resourceId", "x");
  const res = await app("SUPER_ADMIN")("/", { method: "POST", body: form });
  assert.equal(res.status, 403);
});

test("every file type the screens write is mapped", () => {
  const found = new Set();
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(p);
      else if (/\.tsx?$/.test(e.name)) {
        const text = readFileSync(p, "utf8");
        for (const re of [/resourceType=([A-Za-z_:-]+)/g, /resourceType="([A-Za-z_:-]+)"/g, /append\("resourceType", "([^"]+)"\)/g, /resourceType: "(org-photo)"/g, /ResourcesType|(?:FILE|ATTACH|PHOTO)_RESOURCE = "([^"]+)"/g, /attachmentsResource: \([^)]*\) => \(\{ type: "([A-Z_]+)"/g]) {
          for (const m of text.matchAll(re)) if (m[1]) found.add(m[1]);
        }
      }
    }
  };
  walk("src");
  assert.ok(found.size > 15, [...found].join(" "));
  assert.deepEqual([...found].filter((t) => !fileAreas(t) && !/^(customers|suppliers)$/.test(t)), []);
});
