// The whole app over Postgres with a key store that never finishes a write or a
// delete: a save must answer all the same, the next list must show it, and equal
// payments sent at the same moment must be booked once.
import test from "node:test";
import assert from "node:assert/strict";
import { app, wholeApp } from "./_app.mjs";
import { pgTestUrl } from "./_url.mjs";

const never = () => new Promise(() => {});

test("saves answer, show in the next list and are booked once while the key store hangs", async () => {
  const { db } = wholeApp();
  const env = {
    HYPERDRIVE: { connectionString: pgTestUrl(db.database) }, ENVIRONMENT: "test", API_CORS_ORIGIN: "", APP_URL: "http://localhost", RESEND_FROM_EMAIL: "",
    SESSION_CACHE: { get: async () => null, put: never, delete: never, list: async () => ({ keys: [] }) },
  };
  const send = async (method, path, body, key) => {
    const headers = { "content-type": "application/json", authorization: "Bearer office-test-session", ...(key && { "idempotency-key": key }) };
    const res = await app.request(`http://localhost${path}`, { method, headers, body: body && JSON.stringify(body) }, env, { waitUntil() {}, passThroughOnException() {} });
    return { status: res.status, body: await res.json() };
  };
  db.raw.exec("INSERT INTO chart_of_accounts (code, name, type, special_account_type) VALUES ('300-0000', 'Debtors', 'ASSET', 'SDC')");
  const made = await send("POST", "/api/customers", { code: "300-Z001", name: "Made Up Shop" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = made.body.data.id;
  const name = async () => (await send("GET", "/api/customers")).body.data.find((r) => r.id === id)?.name;
  assert.equal(await name(), "Made Up Shop");
  assert.equal((await send("PUT", `/api/customers/${id}`, { name: "Made Up Two" })).status, 200);
  assert.equal(await name(), "Made Up Two");

  const pay = { customerId: id, amount: 1000, method: "BANK_TRANSFER", reference: "R1", allocations: [] };
  const both = await Promise.all([1, 2, 3].map(() => send("POST", "/api/payments", pay, "pay-1")));
  assert.equal(both.filter((r) => r.status === 201).length >= 1, true, JSON.stringify(both.map((r) => r.body)));
  for (const r of both) assert.ok(r.status === 201 || r.body.inFlight === true, JSON.stringify(r.body));
  assert.equal((await send("POST", "/api/payments", pay, "pay-1")).status, 201, "a later retry gets the first answer");
  assert.equal(Number(db.raw.prepare("SELECT count(*) AS n FROM payment_records").all()[0].n), 1);
});
