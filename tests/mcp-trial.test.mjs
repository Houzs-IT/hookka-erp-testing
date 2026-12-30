// What a tried proposal is told (src/api/lib/mcp-trial.ts). That a trial changes
// nothing is proven on real Postgres in tests/pg/mcp-trial.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { canBeTried, currentTrial, refusalOf, rowsOfFillUp, trialEnv } from "../src/api/lib/mcp-trial.ts";

test("only a 400 or a 422 with a reason refuses a proposal", () => {
  const got = (status, body = { success: false, error: "Give a name" }) => refusalOf({ answered: true, status, body });
  for (const status of [400, 422]) assert.deepEqual(got(status), { status, said: "Give a name" });
  // 409: the order lock waits, and a changed record is caught at Approve. The rest keeps today's words.
  for (const status of [200, 201, 401, 403, 404, 409, 429, 500, 503]) assert.equal(got(status), null, String(status));
  for (const body of [null, "text", {}, { error: "" }, { error: { code: 1 } }]) assert.equal(got(400, body), null);
  assert.equal(refusalOf({ answered: false, why: "write", detail: "" }), null);
  assert.equal(refusalOf(null), null);
});

test("a trial gets plain settings only", () => {
  const outside = () => new Promise(() => {});
  const env = trialEnv({ APP_URL: "x", N: 1, DATABASE_URL: "x", SENTRY_DSN: "x", HYPERDRIVE: { connectionString: "x" }, REVIEW_FILES: { put() {} }, FUTURE_BINDING: { send() {} }, SESSION_CACHE: { put() { throw new Error("real store"); } } }, outside);
  assert.deepEqual(Object.keys(env).sort(), ["APP_URL", "N", "SESSION_CACHE"]);
  return env.SESSION_CACHE.put("k", "v");
});

test("routes that send, and nothing outside the ERP, are never tried; no trial runs by itself", () => {
  for (const p of ["/api/mail-center/send", "/api/meetings", "/api/it-support/tickets", "/api/agents/x", "/api/delivery-agent/run", "/api/doc-import/files", "/api/scan-po", "/other"]) assert.equal(canBeTried(p), false, p);
  for (const p of ["/api/customers", "/api/purchase-orders/po1", "/api/meetings-x"]) assert.equal(canBeTried(p), true, p);
  assert.equal(currentTrial(), undefined);
});

test("an UPDATE without values of its own becomes the question whether it touches a row; anything unclear stays a write", () => {
  const asked = (q) => rowsOfFillUp(q)?.replace(/\s+/g, " ") ?? null;
  assert.equal(asked("UPDATE orders SET org = 'A' WHERE org IS NULL OR org = ''"), "SELECT 1 FROM orders WHERE org IS NULL OR org = '' LIMIT 1");
  assert.equal(
    asked("UPDATE lines p SET no = r.rn FROM (SELECT id, 1 AS rn FROM lines WHERE no IS NULL) r WHERE p.id = r.id"),
    "SELECT 1 FROM lines p, (SELECT id, 1 AS rn FROM lines WHERE no IS NULL) r WHERE p.id = r.id LIMIT 1",
  );
  assert.equal(asked("UPDATE a SET b = ' WHERE ' WHERE c IS DISTINCT FROM d"), "SELECT 1 FROM a WHERE c IS DISTINCT FROM d LIMIT 1");
  for (const q of ["UPDATE a SET b = 1", "UPDATE a SET b = $1 WHERE c = 1", "UPDATE a SET b = 1 WHERE c = 1 RETURNING id", "UPDATE a SET b = 1 WHERE c = 1; DELETE FROM a", "DELETE FROM a WHERE b = 1", "WITH x AS (SELECT 1) UPDATE a SET b = 1 WHERE c = 1"]) assert.equal(asked(q), null, q);
});
