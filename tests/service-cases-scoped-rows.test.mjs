// The Service Cases lists (desktop and phone) read only the deliveries of the
// cases shown, not every delivery order of the company.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register("./_alias-loader.mjs", import.meta.url);
globalThis.__BUILD_ID__ = "test-build";
const { scopeUrls, settleScoped } = await import("../src/lib/use-scoped-rows.ts");

const BASE = "/x?scope=";
const empty = () => ({ good: new Map(), failed: new Set() });

test("scopeUrls: none, chunks of 100, stable order, no duplicates, encoded", () => {
  assert.deepEqual(scopeUrls(BASE, []), []);
  const ids = Array.from({ length: 101 }, (_, i) => `id-${String(i).padStart(3, "0")}`);
  assert.equal(scopeUrls(BASE, ids).length, 2);
  assert.deepEqual(scopeUrls(BASE, [...ids].reverse()), scopeUrls(BASE, ids));
  assert.deepEqual(scopeUrls(BASE, ["b", "", "a", "b"]), [`${BASE}a,b`]);
  assert.deepEqual(scopeUrls(BASE, ["a b", "c,d"]), [`${BASE}a%20b,c%2Cd`]);
});

test("settleScoped: a failure keeps the last good rows and is marked until a good answer", () => {
  const good = settleScoped(empty(), "u", { ok: true, data: { data: [1] } });
  assert.deepEqual(good.good.get("u"), [1]);
  assert.equal(good.failed.has("u"), false);
  const failed = settleScoped(good, "u", { ok: false, data: { data: [9] } });
  assert.deepEqual(failed.good.get("u"), [1]);
  assert.equal(failed.failed.has("u"), true);
  const again = settleScoped(failed, "u", { ok: true, data: { data: [2] } });
  assert.deepEqual(again.good.get("u"), [2]);
  assert.equal(again.failed.has("u"), false);
  const stored = settleScoped(empty(), "u", { ok: false, data: { data: [7] } });
  assert.deepEqual(stored.good.get("u"), [7]);
  assert.equal(stored.failed.has("u"), true);
});

test("neither list reads the delivery orders or production orders unscoped", () => {
  for (const p of ["src/pages/service-cases/index.tsx", "src/pages/m/screens/cases/use-case-rows.ts"]) {
    const src = readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /["'`]\/api\/delivery-orders["'`]/, p);
    assert.match(src, /fields=case-pipeline&scope=/, p);
    assert.match(src, /include=jobCards&scope=/, p);
  }
});
