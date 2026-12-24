// BUG-2026-12-25-979: PUT /api/customers/:id wrote the customer and each hub one
// by one, so a failure half way left half a save and said "Invalid request body".
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import app from "../src/api/routes/customers.ts";

const CUSTOMER = {
  id: "cust-1", orgId: "org-hookka", code: "C001", name: "Alpha",
  creditLimitSen: 0, outstandingSen: 0, isActive: 1,
};
const NOT_SAVED = "The customer was not saved. Nothing was changed. Please try again.";
const UNREAD = "Customer saved, but the answer could not be read back. Reload to check.";
const PG_TEXT = 'duplicate key value violates unique constraint "delivery_hubs_pkey"';

function makeDB({ batchError, hubReadError, insertError, readBackError } = {}) {
  const log = { batches: [], runs: [] };
  const stmt = (sql, binds = []) => ({
    sql,
    binds,
    bind: (...b) => stmt(sql, b),
    all: async () => {
      if (/SELECT \* FROM delivery_hubs/i.test(sql) && hubReadError) throw new Error(PG_TEXT);
      return { results: [], success: true };
    },
    first: async () => {
      if (!/SELECT \* FROM customers/i.test(sql)) return null;
      if (readBackError) throw new Error(PG_TEXT);
      return CUSTOMER;
    },
    run: async () => {
      if (insertError && /INSERT INTO customers/i.test(sql)) throw new Error(PG_TEXT);
      log.runs.push(sql);
      return { success: true, results: [], meta: { changes: 0 } };
    },
  });
  const db = {
    prepare: (sql) => stmt(sql),
    batch: async (statements) => {
      log.batches.push(statements);
      if (batchError) throw new Error(PG_TEXT);
      return statements.map(() => ({ success: true, results: [], meta: { changes: 0 } }));
    },
  };
  return { db, log };
}

async function send(method, path, body, opts) {
  const { db, log } = makeDB(opts);
  const parent = new Hono();
  parent.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("orgId", "org-hookka");
    c.set("userRole", "SUPER_ADMIN");
    c.set("userId", "u-test");
    await next();
  });
  parent.route("/api/customers", app);
  const res = await parent.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json(), log };
}

const put = (body, opts) => send("PUT", "/api/customers/cust-1", body, opts);
// A potential customer needs no creditor code, so no code check runs.
const post = (opts) => send("POST", "/api/customers", { name: "Beta", customerStage: "POTENTIAL" }, opts);

const HUBS = {
  phone: "012",
  deliveryHubs: [{ id: "hub-1", shortName: "A" }, { id: "hub-2", shortName: "B" }],
  deletedHubIds: ["hub-3"],
};
const saveBatch = (log) => log.batches.filter((b) => /UPDATE customers SET/.test(b[0].sql));

test("customer and hubs are written in one batch, customer then delete then upserts", async () => {
  const res = await put(HUBS);
  assert.equal(res.status, 200);
  assert.equal(saveBatch(res.log).length, 1);
  const sqls = saveBatch(res.log)[0].map((s) => s.sql);
  assert.equal(sqls.length, 4);
  assert.match(sqls[0], /UPDATE customers SET/);
  assert.match(sqls[1], /DELETE FROM delivery_hubs/);
  assert.match(sqls[2], /INSERT INTO delivery_hubs/);
  assert.match(sqls[3], /INSERT INTO delivery_hubs/);
  assert.deepEqual(res.log.runs.filter((s) => /(UPDATE customers |delivery_hubs)/.test(s) && !/ALTER TABLE/.test(s)), []);
});

test("a failed write answers 500 with a plain sentence", async () => {
  const res = await put(HUBS, { batchError: true });
  assert.equal(res.status, 500);
  assert.equal(res.body.error, NOT_SAVED);
});

test("broken JSON is still a 400", async () => {
  const res = await put("{nope");
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "Invalid request body");
});

test("a failed rename copy does not fail the save", async () => {
  // The copy swallows its own per-table errors; a name that is not text is
  // what makes the call itself throw.
  const res = await put({ name: 123 });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
});

test("a failed read after the save says it was saved", async () => {
  const res = await put(HUBS, { hubReadError: true });
  assert.equal(res.status, 500);
  assert.equal(res.body.error, UNREAD);
});

test("a hub left out of the list is not deleted", async () => {
  const res = await put({ deliveryHubs: [{ id: "hub-1" }] });
  assert.equal(res.status, 200);
  assert.equal(saveBatch(res.log)[0].some((s) => /DELETE/.test(s.sql)), false);
});

test("create: a failed insert says it was not created", async () => {
  const res = await post({ insertError: true });
  assert.equal(res.status, 500);
  assert.equal(res.body.error, "The customer was not created. Please try again.");
});

test("create: a failed read after the insert says it was created", async () => {
  const res = await post({ readBackError: true });
  assert.equal(res.status, 500);
  assert.equal(res.body.error, "Customer created, but the answer could not be read back. Reload to check.");
});
