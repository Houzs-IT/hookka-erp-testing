// Owner 2026-12-30: the Board Report showed old figures and Refresh did not help. A kept report of any month is called
// old, a part is brought up to date before the report is built, and a poll never starts a build.
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";
import { Hono } from "hono";
import { loadBoardSources } from "../../src/api/lib/board-report-sources.ts";

const get = async (call, path) => {
  const r = await call("GET", path);
  assert.ok(r.status < 300, `${path} ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  return r.body;
};

test("the report of a closed month is rebuilt from up-to-date parts", async () => {
  const { db, call } = wholeApp();
  const board = "/api/reports/board?month=2026-10";
  assert.deepEqual(await get(call, `${board}&kept=1`), { success: true, none: true });
  assert.deepEqual(await get(call, `${board}&poll=1`), { success: true, none: true }, "a poll builds nothing");
  assert.equal((await call("GET", "/api/reports/board/part?month=2026-10&part=nonsense")).status, 400);

  // A P&L copy, then a bill dated in that month arrives.
  const pl = () => get(call, "/api/accounting/pl?period=2026-10");
  const first = await pl();
  assert.equal(first.stale, undefined);
  db.raw.exec("INSERT INTO kv_config (key, value, updated_at) VALUES ('board_report_cache:2026-10', '{\"generatedAt\":\"2026-11-25T08:12:39.502Z\",\"notes\":{}}', '2026-11-25T08:12:39.502Z')");
  db.raw.exec("INSERT INTO customers (id, code, name) VALUES ('c1', '300-A', 'Test Customer')");
  db.raw.exec("INSERT INTO invoices (id, invoice_no, customer_id, customer_name, status, invoice_date, subtotal_sen, total_sen, org_id, created_at, updated_at) VALUES ('i1', 'INV-1', 'c1', 'Test Customer', 'SENT', '2026-10-15', 100000, 100000, 'hookka', '2099-01-01T00:00:00Z', '2099-01-01T00:00:00Z')");

  assert.equal((await get(call, "/api/reports/board/part?month=2026-10&part=plCur")).current, true);
  const after = await pl();
  assert.equal(after.stale, undefined, "waited for, not handed the last copy");
  assert.ok(after.builtAt > first.builtAt || first.builtAt === undefined, `${first.builtAt} -> ${after.builtAt}`);

  const kept = await get(call, `${board}&kept=1`);
  assert.deepEqual([kept.data.old, kept.data.generatedAt], [true, "2026-11-25T08:12:39.502Z"]);

  let built = await get(call, `${board}&rebuild=1`);
  for (const until = Date.now() + 40_000; built.building && Date.now() < until;) built = await get(call, `${board}&poll=1`);
  assert.ok(built.data?.generatedAt > "2026-12", JSON.stringify(built).slice(0, 200));
  assert.equal((await get(call, `${board}&kept=1`)).data.generatedAt, built.data.generatedAt, "kept for the next reader");
});

// The revenue split hands a closed month's kept copy first and checks it behind. The report is
// kept, so it cannot ask again: its own reading waits for the check.
test("the report does not take a kept revenue split that has not been checked", async () => {
  const { db } = wholeApp();
  // Past its short expiry and built before a correction.
  const copy = JSON.stringify({ __swr: 1, v: { departments: [], from: "old copy" }, soft: 0, at: 0 });
  const stored = new Map([["dashboard:revenue-split:hookka:v4:2026-09", copy]]);
  const kv = { get: async (k) => (stored.has(k) ? JSON.parse(stored.get(k)) : null), put: async (k, v) => void stored.set(k, v), delete: async () => {} };
  const app = new Hono();
  app.use("*", async (c, next) => { for (const [k, v] of Object.entries({ DB: db, orgId: "hookka", userRole: "SUPER_ADMIN", userId: "u1" })) c.set(k, v); await next(); });
  const behind = [];
  app.get("/", async (c) => {
    const sources = await loadBoardSources(c, "2026-10", "2026-12-30");
    return c.json({ split: sources.revSplitPrev, still: c.get("freshCopy") ?? null });
  });
  const res = await app.request("/", undefined, { SESSION_CACHE: kv }, { waitUntil: (p) => void behind.push(p), passThroughOnException() {} });
  const body = await res.json();
  await Promise.allSettled(behind);
  assert.equal(body.split.ok, true, JSON.stringify(body.split));
  assert.notEqual(body.split.data.from, "old copy");
  assert.equal(body.still, null, "nothing else in the request is asked to wait");
});
