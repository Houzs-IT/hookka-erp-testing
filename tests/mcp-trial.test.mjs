// What a tried proposal is told (src/api/lib/mcp-trial.ts). That a trial changes
// nothing is proven on real Postgres in tests/pg/mcp-trial.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { canBeTried, currentTrial, refusalOf, trialEnv } from "../src/api/lib/mcp-trial.ts";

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
