// ---------------------------------------------------------------------------
// security-mcp-path-canonical.test.mjs — MCP erp_get path bypass (security
// retest 2026-12-15: a rewritten path read the full user list).
//
// classifyPath checked the path as text, but the in-process request routes on
// a different spelling: Hono percent-decodes the path (`/api/%75sers` ->
// `/api/users`) and the URL parser folds dot segments (`%2e%2e`). A path is
// now accepted only in one canonical spelling, and every inner request
// (innerGet: erp_get, get_document, get_file, export, quick answers;
// innerAction: confirmed writes) re-checks it before it is sent.
//
// Behavioural: classifyPath / isCanonicalApiPath directly, plus a real Hono app
// proving every accepted path routes to exactly the path that was checked.
// No database, no network, no real data.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}

const { classifyPath, isCanonicalApiPath, isCanonicalInnerTarget } = await import(
  pathToFileURL(resolve(process.cwd(), "src/api/lib/mcp-access.ts")).href
);

const ATTACKS = [
  "/api/%75sers",
  "/api/user%73",
  "/api/%55SERS",
  "/api/sales-orders/%2e%2e/users",
  "/api/sales-orders/%2E%2E/users",
  "/api/sales-orders/..%2fusers",
  "/api/sales-orders/%2e%2e%2fusers",
  "/api/sales-orders/../users",
  "/api/sales-orders/./../users",
  "/api/sales-orders//../users",
  "/api/sales-orders\\..\\users",
  "/api/USERS",
  "/api/Users",
  "/api/users.",
  "/api/sales-orders./../users",
  "/api/users;x=1",
  "/api/sales-orders;/../users",
  "/api/user-permissions%2fzz",
  "/api/%61uth/me",
  "/api/kv-config%2Fzz",
  "/api/sales-orders/%252e%252e/users",
  "/api/sales-orders/zz%00",
  "/api/sales-orders/ zz",
  "/api/sales-orders?x=1",
  "/api/sales-orders#x",
  "/api/(users)",
  "/api/sales-orders/(../users",
  "/api/sales-orders/%28K%29",
];

test("encoded, dotted, doubled, backslashed, cased and ;-param paths are refused", () => {
  for (const p of ATTACKS) {
    const d = classifyPath(p);
    assert.equal(d.ok, false, `must refuse: ${p}`);
  }
});

test("denied modules stay denied in their plain spelling", () => {
  for (const p of ["/api/users", "/api/users/zz-1", "/api/user-permissions", "/api/auth/me", "/api/kv-config", "users"]) {
    assert.equal(classifyPath(p).ok, false, p);
  }
});

test("normal paths still work", () => {
  for (const p of ["/api/sales-orders", "/api/sales-orders/zz-so-1", "sales-orders", "/api/customers", "/api/delivery-orders/ZZ-DO-2412-001", "/api/bom/templates/bom-tpl-1003-(K)", "/api/bom/templates/bom-tpl-5530-2A(LHF)"]) {
    const d = classifyPath(p);
    assert.equal(d.ok, true, `must allow: ${p} (${d.reason ?? ""})`);
  }
});

test("every accepted path routes to exactly the path that was checked", async () => {
  const app = new Hono();
  app.all("*", (c) => c.text(c.req.path));
  const candidates = [...ATTACKS, "/api/sales-orders", "/api/sales-orders/zz-so-1", "/api/customers/zz-c.1", "/api/bom/templates/bom-tpl-1003-(K)"];
  for (const p of candidates) {
    const full = p.startsWith("/api/") ? p : `/api/${p}`;
    if (!isCanonicalApiPath(full)) continue;
    const res = await app.fetch(new Request("https://zz.invalid" + full));
    assert.equal(await res.text(), full, `routed path differs from checked path: ${full}`);
  }
  // The bug itself: Hono decodes before routing, so text checks on the raw path are not enough.
  const res = await app.fetch(new Request("https://zz.invalid/api/%75sers"));
  assert.equal(await res.text(), "/api/users");
});

test("inner request targets: the path part must be canonical, the query may be encoded", () => {
  assert.equal(isCanonicalInnerTarget("/api/files?resourceType=SO&resourceId=zz%20id"), true);
  assert.equal(isCanonicalInnerTarget("/api/meetings/calendar?from=2026-12-01&to=2026-12-31"), true);
  assert.equal(isCanonicalInnerTarget("/api/files/%2e%2e/users?x=1"), false);
  assert.equal(isCanonicalInnerTarget("/api/sales-orders/zz%2Fx"), false);
});

test("a colon is taken only in a customer's own options key, and never by erp_get", async () => {
  const key = "/api/kv-config/variants-config:zz-c-1";
  assert.equal(isCanonicalInnerTarget(key), true);
  assert.equal(classifyPath(key).ok, false);
  const app = new Hono();
  app.all("*", (c) => c.text(c.req.path));
  assert.equal(await (await app.fetch(new Request("https://zz.invalid" + key))).text(), key);
  for (const p of ["/api/kv-config/variants-config:", "/api/kv-config/variants-config:..", "/api/kv-config/variants-config:zz/../mcp_actions_enabled", "/api/kv-config/variants-config:%2e%2e", "/api/kv-config/mcp:zz", "/api/kv-config/x:zz", "/api/users:zz", "/api/kv-config/variants-config:zz\n"]) {
    assert.equal(isCanonicalInnerTarget(p), false, p);
  }
});

test("innerGet and innerAction re-check the path before the in-process request", () => {
  const src = readFileSync("src/api/routes/mcp.ts", "utf8");
  const get = src.slice(src.indexOf("async function innerGet("), src.indexOf("return appRef.fetch(", src.indexOf("async function innerGet(")));
  assert.match(get, /if \(!isCanonicalInnerTarget\(pathWithQuery\)\)/);
  const act = src.slice(src.indexOf("async function innerAction("), src.indexOf("await appRef.fetch(", src.indexOf("async function innerAction(")));
  assert.match(act, /if \(!isCanonicalInnerTarget\(route\.path\)\)/);
  // No other in-process fetch bypasses those two (the MCP door itself is the third).
  assert.equal((src.match(/appRef\.fetch\(/g) ?? []).length, 3);
});
