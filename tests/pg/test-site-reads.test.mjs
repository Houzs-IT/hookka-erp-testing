// On the test site every read goes through `freshReads` (src/api/worker.ts). Many
// routes put the same wrap around their database once more; both must fit together.
import test from "node:test";
import assert from "node:assert/strict";
import { app, wholeApp } from "./_app.mjs";
import { pgTestUrl } from "./_url.mjs";

const { db } = wholeApp();
const at = { connectionString: pgTestUrl(db.database) };
const env = { HYPERDRIVE: at, HYPERDRIVE_STAGING: at, ENVIRONMENT: "test", API_CORS_ORIGIN: "", APP_URL: "http://localhost", RESEND_FROM_EMAIL: "" };

for (const path of ["/api/customers", "/api/workers", "/api/mrp/plan", "/api/dashboard/overview", "/api/sales-orders?page=1&limit=5"]) {
  test(`the test site answers ${path}`, async () => {
    const later = [];
    const res = await app.request(`https://staging.hookka-erp-testing.pages.dev${path}`,
      { headers: { authorization: "Bearer office-test-session" } }, env, { waitUntil: (p) => later.push(p), passThroughOnException() {} });
    const body = await res.text();
    await Promise.allSettled(later);
    assert.equal(res.status, 200, body.slice(0, 300));
  });
}
