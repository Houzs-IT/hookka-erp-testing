// A database too busy to answer: a route that catches its own errors says 500, which
// no screen asks again. A read says 503 instead (worker.ts), a save keeps its 500.
import assert from "node:assert/strict";
import test from "node:test";
import { wholeApp } from "./_app.mjs";

const { db, call } = wholeApp();
const WAITING = "/api/service-cases/approvals";

test("a read the database was too busy for says try again; a wrong statement and a save do not", async () => {
  assert.equal((await call("GET", WAITING)).status, 200);
  db.raw.exec("INSERT INTO service_cases (id, case_no, status, approval_status) VALUES ('sc1', 'SC-1', 'OPEN', 'PENDING')");
  assert.equal((await call("GET", WAITING)).body.total, 1);

  db.raw.exec("ALTER TABLE service_cases RENAME TO cases_kept");
  const refuse = (code) => db.raw.prepare(`CREATE OR REPLACE FUNCTION no_answer() RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'not now' USING ERRCODE = '${code}'; END $$`).run();
  refuse("57P03");
  db.raw.exec("CREATE VIEW service_cases AS SELECT * FROM cases_kept WHERE no_answer()");
  const busy = await call("GET", WAITING);
  assert.deepEqual([busy.status, busy.body.transient], [503, true], JSON.stringify(busy));
  const save = await call("POST", "/api/service-cases/sc1/approval/request", { kind: "GENERAL" });
  assert.equal(save.status, 500, JSON.stringify(save));

  refuse("22012"); // that is an answer: the statement cannot be worked out
  const wrong = await call("GET", WAITING);
  assert.equal(wrong.status, 500, JSON.stringify(wrong));

  db.raw.exec("DROP VIEW service_cases; ALTER TABLE cases_kept RENAME TO service_cases");
  assert.equal((await call("GET", WAITING)).status, 200);
});
