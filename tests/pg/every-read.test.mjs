// Every page of the app opened once: each GET route of the real app, on real
// Postgres, by a signed-in office user and by a worker's phone. None may answer
// with a server error, and the database may not refuse a statement on the way.
import test from "node:test";
import assert from "node:assert/strict";
import { app, SQL_ERROR, wholeApp, WORKER } from "./_app.mjs";

// Answers that need a key or another service this place does not have.
const OUTSIDE = /no network in these tests|not connected yet|file storage unavailable|not configured|API[_ ]key|R2 |bucket|Google|binding|secret/i;
const KNOWN = [];

const { db, call } = wholeApp();
db.raw.exec(`
  INSERT INTO departments (id, code, name, short_name, sequence, is_production) VALUES ('d1', 'WEBBING', 'Webbing', 'WEB', 1, 1);
  INSERT INTO departments (id, code, name, short_name, sequence, is_production) VALUES ('d2', 'FOAM', 'Foam', 'FOAM', 2, 1);
  INSERT INTO workers (id, emp_no, name, status, department_id, department_code, basic_salary_sen, join_date) VALUES ('w1', 'E1', 'Worker One', 'ACTIVE', 'd1', 'WEBBING', 200000, '2020-01-01');
  INSERT INTO worker_tokens (token, worker_id) VALUES ('phone-test-token', 'w1');`);

const paths = [...new Set(app.routes.filter((r) => r.method === "GET" && r.path.startsWith("/api/") && !r.path.includes("*")).map((r) => r.path))].sort();
const wrong = [];
for (const path of paths) {
  test(`GET ${path}`, async () => {
    const headers = path.startsWith("/api/worker/") ? WORKER : undefined;
    const month = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 7);
    const url = path.replace(/:(\w+)(\{[^}]*\})?/g, (_, name) => (/period|month/.test(name) ? month : /date/i.test(name) ? `${month}-01` : "x"));
    const res = await call("GET", url, undefined, headers);
    const refused = res.errors.filter((e) => SQL_ERROR.test(e));
    const failed = res.status >= 500 && !OUTSIDE.test(JSON.stringify(res.body) + res.errors.join(" "));
    if (KNOWN.includes(path)) return;
    if (failed || refused.length) wrong.push(path);
    assert.ok(!failed && !refused.length, `${res.status} ${JSON.stringify(res.body).slice(0, 300)}\n${res.errors.join("\n").slice(0, 2000)}`);
  });
}
