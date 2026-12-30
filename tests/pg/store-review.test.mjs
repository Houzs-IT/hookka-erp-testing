// The store-review copy end to end (docs/STORE-REVIEW-COPY.md), on a real
// Postgres with real grants: the whole app behind the Pages Function, "real"
// rows in public, the copy built by the setup script's own code, and every
// request routed the way the live site routes it.
//
// One process stands in for two Workers here, so module variables are shared,
// which they are not when deployed. Nothing below relies on that.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import postgres from "postgres";
import { pgTestUrl } from "./_url.mjs";
import { SQL_ERROR, wholeApp } from "./_app.mjs";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { onRequest } = await import("../../functions/api/[[route]].ts");
const { app } = await import("./_app.mjs");
const { payslipCard } = await import("../../src/pages/worker/pay-card.tsx");
const { generatePayslipHTML } = await import("../../src/lib/generate-payslip-pdf.ts");
const { reviewHandler } = await import("../../src/api/lib/review-app.ts");
const { buildReviewCopy, planReviewCopy } = await import("../../scripts/lib/review-copy.mjs");

const DB_PASSWORD = "local-test-only-password-0000";
const PASSWORD = "Invented-Passphrase-7410";
const ORIGIN = "https://erp.example.test";
const SECRET = "REALSECRET";
const ADMIN_ROLE = "rv_test_admin";

function fakeKv() {
  const map = new Map();
  return {
    map,
    async get(key, opts) {
      const v = map.get(key) ?? null;
      return v !== null && (opts === "json" || opts?.type === "json") ? JSON.parse(v) : v;
    },
    async getWithMetadata(key, opts) { return { value: await this.get(key, opts), metadata: null }; },
    async put(key, value) { map.set(key, String(value)); },
    async delete(key) { map.delete(key); },
    async list({ prefix = "" } = {}) { return { keys: [...map.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
  };
}

let db, admin, reaper, liveEnv, reviewEnvVars, built, serve;
const kv = fakeKv();
const held = new Map();
const bucket = {
  held,
  async put(key, bytes, opts) { held.set(key, { bytes, ...opts }); },
  async get(key) { const o = held.get(key); return o ? { body: new Response(o.bytes).body, size: o.bytes.byteLength, httpMetadata: o.httpMetadata } : null; },
  async delete(key) { held.delete(key); },
  async list() { return { truncated: false, objects: [...held].map(([key, o]) => ({ key, size: o.bytes.byteLength, uploaded: new Date(0) })) }; },
};
const errors = [];

const asAdminRole = () => { const u = new URL(pgTestUrl(db.database)); u.username = ADMIN_ROLE; u.password = DB_PASSWORD; return u.href; };
const asReviewRole = () => { const u = new URL(pgTestUrl(db.database)); u.username = "hookka_review"; u.password = DB_PASSWORD; return u.href; };

async function dropRole(sql, name) {
  const [there] = await sql`SELECT 1 AS x FROM pg_roles WHERE rolname = ${name}`;
  if (!there) return;
  await sql.unsafe(`DROP OWNED BY ${name}`);
  await sql.unsafe(`DROP ROLE ${name}`);
}

before(async () => {
  db = wholeApp().db;
  db.raw.exec(`
    INSERT INTO customers (id, code, name, org_id, is_active) VALUES ('c-real', '${SECRET}-C', '${SECRET} Customer', 'hookka', 1);
    INSERT INTO products (id, code, name, category, status, org_id, base_price_sen) VALUES ('p-real', '${SECRET}-P', '${SECRET} Sofa', 'SOFA', 'ACTIVE', 'hookka', 987654321);
    INSERT INTO sales_orders (id, company_so, company_so_id, customer_id, customer_name, status, org_id, total_sen) VALUES ('so-real', '${SECRET}-SO', '${SECRET}-SO', 'c-real', '${SECRET} Customer', 'IN_PRODUCTION', 'hookka', 987654321);
    INSERT INTO production_orders (id, po_no, sales_order_id, line_no, customer_name, product_code, product_name, item_category, quantity, status, org_id) VALUES ('po-real', '${SECRET}-SO-01', 'so-real', 1, '${SECRET} Customer', '${SECRET}-P', '${SECRET} Sofa', 'SOFA', 1, 'IN_PROGRESS', 'hookka');
    INSERT INTO suppliers (id, code, name, status, org_id, is_active) VALUES ('s-real', '${SECRET}-S', '${SECRET} Supplier', 'ACTIVE', 'hookka', 1);
    INSERT INTO workers (id, emp_no, name, department_code, phone, status) VALUES ('w-real', 'EMP-001', '${SECRET} Worker', 'UPHOLSTERY', '012-0001234', 'ACTIVE');
    INSERT INTO worker_tokens (token, worker_id, issued_at, expires_at) VALUES ('real-phone-token', 'w-real', 1, 4102444800000);
    INSERT INTO worker_pins (worker_id, pin, updated_at) VALUES ('w-real', 'not-a-hash', '2026-01-01');
  `);

  // The setup runs as an ordinary owner with CREATEROLE, as the hosted admin
  // login is; a superuser would hide a missing grant.
  const root = postgres(pgTestUrl(db.database), { max: 1, onnotice() {} });
  await dropRole(root, "hookka_review");
  await dropRole(root, ADMIN_ROLE);
  await root.unsafe(`CREATE ROLE ${ADMIN_ROLE} LOGIN CREATEROLE PASSWORD '${DB_PASSWORD}'`);
  await root.unsafe(`GRANT CREATE ON DATABASE "${db.database}" TO ${ADMIN_ROLE}`);
  await root.unsafe(`DO $$ DECLARE r record; BEGIN
    FOR r IN SELECT format('ALTER %s public.%I OWNER TO ${ADMIN_ROLE}', CASE c.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW' ELSE 'TABLE' END, c.relname) AS q
      FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'v', 'S')
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype IN ('a', 'i', 'e')) ORDER BY c.relkind
    LOOP EXECUTE r.q; END LOOP; END $$`);
  await root.end();

  reaper = postgres(pgTestUrl(db.database).replace("hyperdrive.local", "reaper"), { max: 1, onnotice() {} });
  admin = postgres(asAdminRole(), { max: 1, onnotice() {} });
  built = await buildReviewCopy(admin, { password: DB_PASSWORD, appUrl: ORIGIN });

  liveEnv = { HYPERDRIVE: { connectionString: pgTestUrl(db.database) }, SESSION_CACHE: kv, ENVIRONMENT: "test", API_CORS_ORIGIN: ORIGIN, APP_URL: ORIGIN, RESEND_FROM_EMAIL: "" };
  reviewEnvVars = { HYPERDRIVE: { connectionString: asReviewRole() }, SESSION_CACHE: kv, API_CORS_ORIGIN: ORIGIN, APP_URL: ORIGIN, RESEND_API_KEY: "must-not-pass-through", REVIEW_FILES: bucket };
  serve = reviewHandler(app);
  liveEnv.REVIEW_APP = { fetch: (request) => serve(request, reviewEnvVars, { waitUntil() {}, passThroughOnException() {} }) };
});

after(async () => {
  await admin?.end();
  await reaper?.end();
  const root = postgres(pgTestUrl(db.database), { max: 1, onnotice() {} });
  await root`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`;
  // The admin owns public by now; hand it back before the role goes.
  await root.unsafe(`REASSIGN OWNED BY ${ADMIN_ROLE} TO CURRENT_USER`);
  await dropRole(root, "hookka_review");
  await dropRole(root, ADMIN_ROLE);
  await root.end();
});

/** One request to the live address. `jar` keeps cookies the way a browser does. */
async function call(method, path, { body, jar, headers = {}, env = liveEnv } = {}) {
  const sent = { "content-type": "application/json", ...headers };
  if (jar?.size) sent.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  if (jar?.get("hookka_csrf")) sent["x-csrf-token"] = jar.get("hookka_csrf");
  const later = [];
  const said = { error: console.error, warn: console.warn, log: console.log };
  console.error = console.warn = console.log = (...a) => errors.push(a.map((x) => (x instanceof Error ? x.message : typeof x === "string" ? x : JSON.stringify(x))).join(" "));
  try {
    const request = new Request(`${ORIGIN}${path}`, { method, headers: sent, body: body && JSON.stringify(body) });
    const res = await onRequest({ request, env, waitUntil(p) { later.push(p); }, passThroughOnException() {} });
    const text = await res.text();
    await Promise.allSettled(later);
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const at = pair.indexOf("=");
      if (jar) pair.slice(at + 1) ? jar.set(pair.slice(0, at), pair.slice(at + 1)) : jar.delete(pair.slice(0, at));
    }
    let json;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: res.status, body: json, text };
  } finally {
    Object.assign(console, said);
    // A Worker's connection ends with its request; here it would stay open.
    await reaper`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'idle' AND application_name = 'hyperdrive.local'`;
  }
}

const rows = async (sql) => {
  const c = postgres(pgTestUrl(db.database), { max: 1, onnotice() {} });
  try { return await c.unsafe(sql); } finally { await c.end(); }
};
const count = async (table) => (await rows(`SELECT count(*)::int AS n FROM ${table}`))[0].n;

const office = new Map();
let phone;

test("the copy is complete, and the admin that built it can still read all of it", async () => {
  assert.deepEqual(built.seedProblems, []);
  assert.ok(built.tables > 300);
  const plan = await planReviewCopy(admin);
  assert.equal(plan.schemaMark, "hookka store-review copy");
  const blind = await rows(`SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'review'::regnamespace AND c.relkind = 'r'
    AND NOT has_table_privilege('${ADMIN_ROLE}', c.oid, 'SELECT')`);
  assert.deepEqual([...blind], [], "the nightly dump would fail on these");
});

test("the review login cannot read or write a real table, by any spelling", async () => {
  const review = postgres(asReviewRole(), { max: 1, onnotice() {} });
  try {
    await assert.rejects(review`SELECT * FROM public.customers`, /permission denied/);
    await assert.rejects(review`UPDATE public.customers SET name = 'x'`, /permission denied/);
    await assert.rejects(review`CREATE TABLE public.t (x int)`, /permission denied/);
    await review`SET search_path = public`;
    await assert.rejects(review`SELECT * FROM customers`, /permission denied/);
  } finally {
    await review.end();
  }
});

test("the reviewer sets a password from the one-time link and signs in", async () => {
  const token = built.inviteUrl.split("/invite/")[1];
  assert.match(token, /^rv_/);
  const invite = await call("GET", `/api/auth/invite/${token}`);
  assert.equal(invite.status, 200, invite.text);
  const accepted = await call("POST", "/api/auth/accept-invite", { body: { token, password: PASSWORD, displayName: "Store Reviewer" } });
  assert.equal(accepted.status, 200, accepted.text);
  const signedIn = await call("POST", "/api/auth/login", { body: { email: "Reviewer@Store-Review.invalid", password: PASSWORD }, jar: office });
  assert.equal(signedIn.status, 200, signedIn.text);
  assert.match(office.get("hookka_session"), /^rv_/);
  assert.equal(office.get("hk_review"), "1");
  assert.equal(await count("public.users"), 1, "no user was added to the real side");
  assert.equal(await count("public.user_sessions"), 1);
});

test("the reviewer's worker sign-in sets its PIN on first use", async () => {
  const phoneLast4 = built.phoneLast4;
  const ask = await call("POST", "/api/worker-auth/login", { body: { empNo: "review01" } });
  assert.equal(ask.body.error, "PIN_NOT_SET", ask.text);
  const set = await call("POST", "/api/worker-auth/login", { body: { empNo: "REVIEW01", firstTimePin: "246810", phoneLast4 } });
  assert.equal(set.status, 200, set.text);
  phone = { "x-worker-token": set.body.token };
  assert.match(set.body.token, /^rv_/);
  const me = await call("GET", "/api/worker-auth/me", { headers: phone });
  assert.equal(me.status, 200, me.text);
  assert.equal(await count("public.worker_pins"), 1);
});

test("My Pay shows the reviewer's finalised payslip and prints it", async () => {
  const month = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 7);
  const screen = await call("GET", "/api/worker/payslips", { headers: phone });
  assert.equal(screen.status, 200, screen.text);
  const { current, history } = screen.body.data;
  // The Print button is drawn for the current month only, once it is approved.
  assert.equal(current.period, month);
  assert.equal(current.payslipStatus, "APPROVED");
  const [slip] = history;
  assert.equal(slip.period, month);
  assert.equal(slip.netSen, 189795);
  const card = payslipCard(slip, { periodLabel: month, payMode: current.payMode }, (key) => key);
  assert.ok(card, "the lines add up to the net, so the full card is drawn");
  assert.equal(card.isEstimate, false);
  const print = await call("GET", `/api/worker/payslip/${month}`, { headers: phone });
  assert.equal(print.status, 200, print.text);
  const paper = generatePayslipHTML(print.body.data);
  for (const shown of ["Store Reviewer", "REVIEW01", "1,897.95", "APPROVED"]) assert.ok(paper.includes(shown), shown);
  assert.doesNotMatch(paper, /Income tax \(PCB\):/, "no note about a tax nobody worked out");
  assert.ok(!paper.includes(SECRET));
});

test("nothing a reviewer presses can change, lock or remove a shared sign-in", async () => {
  const [{ id: userId }] = await rows("SELECT id FROM review.users WHERE email = 'reviewer@store-review.invalid'");
  const other = new Map();
  const second = await call("POST", "/api/auth/login", { body: { email: "reviewer@store-review.invalid", password: PASSWORD }, jar: other });
  assert.equal(second.status, 200, second.text);
  const [session] = (await call("GET", "/api/auth/sessions", { jar: office })).body.data.filter((s) => !s.current);
  const newPassword = "Another-Passphrase-9630";
  const attempts = [
    ["POST", "/api/auth/change-password", { oldPassword: PASSWORD, newPassword }],
    ["POST", "/api/auth/reset-password", { token: "rv_x", newPassword }],
    ["POST", "/api/auth/totp/setup-start", {}],
    ["POST", "/api/auth/totp/enroll", {}],
    ["POST", "/api/auth/totp/setup-confirm", { code: "000000" }],
    ["POST", "/api/auth/totp/disable", { password: PASSWORD }],
    ["POST", "/api/auth/sessions/revoke-others", {}],
    ["DELETE", `/api/auth/sessions/${session.id}`],
    ["PUT", `/api/users/${userId}`, { isActive: false, email: "moved@store-review.invalid" }],
    ["DELETE", `/api/users/${userId}`],
    ["POST", `/api/users/${userId}/reset-password`, { password: newPassword }],
    ["POST", `/api/users/${userId}/reset-2fa`, {}],
    ["PUT", `/api/user-permissions/${userId}`, { overrides: [] }],
    ["DELETE", `/api/user-permissions/${userId}`],
    ["PUT", "/api/organisations", { activeOrgId: "ohana" }],
    ["POST", "/api/worker-auth/reset-pin", { empNo: "REVIEW01", phoneLast4: built.phoneLast4, newPin: "135790" }],
    ["PUT", "/api/workers/rv-worker-01", { status: "INACTIVE", resignedAt: "2020-01-01" }],
    ["DELETE", "/api/workers/rv-worker-01"],
    ["POST", "/api/workers/rv-worker-01/set-pin", { pin: "135790" }],
    ["POST", "/api/workers/bulk-generate-pins", {}],
    ["POST", "/api/workers", { name: "Demo Twin", empNo: "review01", departmentId: "rv-dept-1" }],
    ["PUT", "/api/workers/rv-worker-02", { empNo: "Review-01" }],
    ["POST", "/api/workers", { name: "Demo Twin", empNo: ["REVIEW01"], departmentId: "rv-dept-1" }],
    ["PUT", "/api/workers/rv-worker-02", { empNo: ["REVIEW01"] }],
  ];
  for (const [method, path, body] of attempts) {
    const what = `${method} ${path}`;
    const answer = await call(method, path, { body, jar: office });
    assert.equal(answer.status, 409, `${what}: ${answer.text}`);
    assert.match(answer.body.error, /shared by the app reviewers/, what);
    const jar = new Map();
    const signIn = await call("POST", "/api/auth/login", { body: { email: "reviewer@store-review.invalid", password: PASSWORD }, jar });
    assert.equal(signIn.status, 200, `office after ${what}: ${signIn.text}`);
    assert.ok(!signIn.body.totpRequired, what);
    const worker = await call("POST", "/api/worker-auth/login", { body: { empNo: "REVIEW01", pin: "246810" } });
    assert.ok(worker.body.token, `worker after ${what}: ${worker.text}`);
    assert.equal((await call("GET", "/api/auth/me", { jar: office })).status, 200, what);
    assert.equal((await call("GET", "/api/auth/me", { jar: other })).status, 200, `the other reviewer after ${what}`);
    assert.equal((await call("GET", "/api/worker-auth/me", { headers: phone })).status, 200, what);
  }
  const removal = await call("POST", "/api/worker/account-removal", { headers: phone, body: {} });
  assert.equal(removal.status, 201, removal.text);
  assert.equal((await call("GET", "/api/worker-auth/me", { headers: phone })).status, 200);
  const edit = await call("PUT", "/api/workers/rv-worker-02", { jar: office, body: { position: "Operator" } });
  assert.equal(edit.status, 200, `other invented people stay editable: ${edit.text}`);
});

test("wrong tries from many addresses do not lock a shared sign-in", async () => {
  const from = (n) => ({ "cf-connecting-ip": `203.0.113.${n}` });
  const email = "reviewer@store-review.invalid";
  for (let n = 1; n <= 35; n++) {
    const wrong = await call("POST", "/api/worker-auth/login", { body: { empNo: "REVIEW01", pin: "000000" }, headers: from(n) });
    assert.equal(wrong.status, 401, `wrong PIN ${n}: ${wrong.text}`);
  }
  for (let n = 1; n <= 25; n++) {
    const wrong = await call("POST", "/api/auth/login", { body: { email, password: "Wrong-Passphrase-0000" }, headers: from(n) });
    assert.equal(wrong.status, 401, `wrong password ${n}: ${wrong.text}`);
  }
  const worker = await call("POST", "/api/worker-auth/login", { body: { empNo: "REVIEW01", pin: "246810" }, headers: from(200) });
  assert.ok(worker.body.token, worker.text);
  const signedIn = await call("POST", "/api/auth/login", { body: { email, password: PASSWORD }, headers: from(200) });
  assert.equal(signedIn.status, 200, signedIn.text);
  // One address guessing is still stopped.
  let last;
  for (let n = 0; n < 11; n++) last = await call("POST", "/api/worker-auth/login", { body: { empNo: "REVIEW01", pin: "000000" }, headers: from(201) });
  assert.equal(last.status, 429, last.text);
});

test("the reviewer leads a team, has a quality check, outsource papers and standard times today", async () => {
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const me = await call("GET", "/api/worker-auth/me", { headers: phone });
  assert.equal(me.body.worker.position, "Operator Leader", me.text);
  const clock = await call("GET", "/api/worker/today", { headers: phone });
  assert.ok(!clock.body.data.attendance?.clockIn, "Clock In is there to try");
  assert.equal(clock.body.data.doneToday, 0, clock.text);
  const team = await call("GET", "/api/worker/department-performance", { headers: phone });
  assert.equal(team.body.data.isLeader, true, team.text);
  assert.ok(team.body.data.totals.workerCount >= 4, team.text);
  assert.ok(team.body.data.totals.workingMinutes > 0 && team.body.data.totals.productionMinutes > 0, team.text);
  const qc = await call("GET", "/api/worker/qc-today", { headers: phone });
  assert.equal(qc.body.data.date, today, qc.text);
  assert.equal(qc.body.data.inspections.length, 3, qc.text);
  assert.equal(qc.body.data.inspections[0].items.length, 3);
  assert.ok(qc.body.data.subjects.length > 0, "an open job to check");
  const papers = await call("GET", "/api/worker/outsource-issues", { headers: phone });
  assert.equal(papers.status, 200, papers.text);
  assert.equal(papers.body.data.incomplete.length, 2, papers.text);
  assert.equal(papers.body.data.completedRecent.length, 1, papers.text);
  const times = await call("GET", "/api/worker/wip-times", { headers: phone });
  assert.ok(times.body.data.rows.length > 0, times.text);
  // The fortnight before today: on the 1st, the running month has nothing of the reviewer's yet.
  const earlier = new Date(Date.now() + 8 * 3600_000 - 14 * 86400_000).toISOString().slice(0, 10);
  const month = await call("GET", `/api/worker/history?from=${earlier}&to=${today}`, { headers: phone });
  assert.ok(month.body.data.daily.length > 0 && month.body.data.totals.productionMinutes > 0, month.text);
  const counted = await call("GET", "/api/worker/dept-completed", { headers: phone });
  assert.equal(counted.status, 200, counted.text);
});

test("History and the pay estimate hold no day still to come", async () => {
  const at = Date.now() + 8 * 3600_000;
  const today = new Date(at).toISOString().slice(0, 10);
  const ahead = new Date(at + 45 * 86400_000).toISOString().slice(0, 10);
  const history = await call("GET", `/api/worker/history?from=${today}&to=${ahead}`, { headers: phone });
  assert.equal(history.status, 200, history.text);
  assert.deepEqual(history.body.data.daily.filter((d) => d.date >= today), [], history.text);
  const [{ hours }] = await rows(`SELECT count(*)::int AS hours FROM review.working_hour_entries WHERE worker_id = 'rv-worker-01' AND date::text >= '${today}'`);
  assert.equal(hours, 0);
  const pay = await call("GET", "/api/worker/payslips", { headers: phone });
  const [{ past }] = await rows(`SELECT count(DISTINCT date)::int AS past FROM review.working_hour_entries WHERE worker_id = 'rv-worker-01' AND date::text LIKE '${today.slice(0, 7)}%'`);
  assert.equal(pay.body.data.current.workedDays, past, pay.text);
});

test("the reviewer's scan of a job with no outsource paper completes it", async () => {
  const me = await call("GET", "/api/worker-auth/me", { headers: phone });
  const found = await call("GET", "/api/worker/scan-lookup?q=SO-DEMO-J01-01", { headers: phone });
  assert.equal(found.status, 200, found.text);
  const card = found.body.data[0].jobCards.find((j) => j.departmentCode === "UPHOLSTERY");
  const done = await call("POST", `/api/production-orders/${found.body.data[0].id}/scan-complete`, { headers: phone, body: { jobCardId: card.id, workerId: me.body.worker.id } });
  assert.equal(done.status, 200, done.text);
  const [row] = await rows(`SELECT status FROM review.job_cards WHERE id = '${card.id}'`);
  assert.equal(row.status, "COMPLETED");
  // A job with a paper only goes to the office for approval.
  const held = (await call("GET", "/api/worker/scan-lookup?q=SO-DEMO-P1-01", { headers: phone })).body.data[0];
  const sent = await call("POST", `/api/production-orders/${held.id}/scan-complete`, { headers: phone, body: { jobCardId: held.jobCards.find((j) => j.departmentCode === "UPHOLSTERY").id, workerId: me.body.worker.id } });
  assert.equal(sent.status, 202, sent.text);
});

test("the reviewer's clock in and clock out are what gets counted", async () => {
  const at = { lat: 3.1, lng: 101.6, photo: "data:image/jpeg;base64,QQ==" };
  const before = await call("GET", "/api/worker/today", { headers: phone });
  assert.ok(!before.body.data.attendance?.clockIn, before.text);
  const inn = await call("POST", "/api/worker/clock", { headers: phone, body: { action: "CLOCK_IN", ...at } });
  assert.equal(inn.status, 200, inn.text);
  // As if the punch had been at midnight, so there is time to count whenever this runs.
  await rows("UPDATE review.attendance_records SET clock_in = '00:00' WHERE employee_id = 'rv-worker-01' AND clock_in IS NOT NULL AND date::text = to_char(now() AT TIME ZONE 'Asia/Kuala_Lumpur', 'YYYY-MM-DD')");
  const out = await call("POST", "/api/worker/clock", { headers: phone, body: { action: "CLOCK_OUT", ...at } });
  assert.equal(out.status, 200, out.text);
  const after = (await call("GET", "/api/worker/today", { headers: phone })).body.data.attendance;
  const [h, m] = after.clockOut.split(":").map(Number);
  assert.equal(after.clockIn, "00:00");
  assert.equal(after.workingMinutes, h * 60 + m);
});

const OFFICE_SCREENS = [
  "/api/auth/me", "/api/sales-orders", "/api/customers", "/api/products", "/api/production-orders", "/api/delivery-orders", "/api/invoices",
  "/api/purchase-orders", "/api/suppliers", "/api/workers", "/api/departments", "/api/raw-materials", "/api/attendance", "/api/leaves",
  "/api/announcements", "/api/organisations", "/api/search?q=DEMO", `/api/search?q=${SECRET}`, `/api/sales-orders?search=${SECRET}`,
  "/api/sales-orders/rv-so-1", "/api/customers/rv-cust-1",
];
const PHONE_SCREENS = [
  "/api/worker/today", "/api/worker/history", "/api/worker/racks", "/api/worker/wip-times", "/api/worker/leaves",
  "/api/worker/issues", "/api/worker/penalties", "/api/worker/announcements", `/api/worker/scan-lookup?poNo=${SECRET}-SO-01`,
];

test("lists, search, exports and worker screens show invented rows and no real one", async (t) => {
  const bad = [];
  let demo = 0;
  for (const [path, who] of [...OFFICE_SCREENS.map((p) => [p, { jar: office }]), ...PHONE_SCREENS.map((p) => [p, { headers: phone }])]) {
    errors.length = 0;
    const r = await call("GET", path, who);
    const echoed = path.includes(SECRET) ? r.text.replaceAll(new RegExp(`"(q|query|search|poNo|term)":\\s*"${SECRET}[^"]*"`, "g"), "") : r.text;
    if (echoed.includes(SECRET)) bad.push(`${path}: shows a real row`);
    if (r.status >= 500) bad.push(`${path}: ${r.status} ${r.text.slice(0, 200)}`);
    const broken = errors.filter((e) => SQL_ERROR.test(e));
    if (broken.length) bad.push(`${path}: ${broken[0].slice(0, 200)}`);
    if (r.text.includes("DEMO") || r.text.includes("Demo")) demo += 1;
    t.diagnostic(`${r.status} ${path} ${r.text.length}`);
  }
  assert.deepEqual(bad, [], errors.slice(0, 3).join("\n"));
  assert.ok(demo >= 12, `only ${demo} screens showed demo data`);
});

// Every GET route the app has that needs no id: none may show a real row, and
// none may fail on the copy in a way it does not also fail on the original.
test("every list the app has, not only the main screens", { timeout: 600_000 }, async (t) => {
  const paths = [...new Set(app.routes.filter((r) => r.method === "GET" && !/[:*]/.test(r.path)).map((r) => r.path))];
  const leaks = [];
  const broken = [];
  let ok = 0;
  for (const path of paths) {
    const who = /^\/api\/worker(\/|-auth)/.test(path) ? { headers: phone } : { jar: new Map(office) };
    errors.length = 0;
    const r = await call("GET", path, who);
    if (r.text.includes(SECRET)) leaks.push(path);
    const sql = errors.find((e) => SQL_ERROR.test(e));
    if (r.status >= 500 || sql) {
      const staff = /^\/api\/worker(\/|-auth)/.test(path) ? { headers: { "x-worker-token": "real-phone-token" } } : { headers: { authorization: "Bearer office-test-session" } };
      const real = await call("GET", path, staff);
      broken.push(`${path}: copy ${r.status}, original ${real.status} ${(sql ?? r.text).slice(0, 220)}`);
    } else if (r.status < 300) ok += 1;
  }
  t.diagnostic(`${paths.length} routes, ${ok} answered`);
  for (const b of broken) t.diagnostic(b);
  assert.deepEqual(leaks, []);
});

test("a real record asked for by its id is not there", async () => {
  for (const path of ["/api/sales-orders/so-real", "/api/customers/c-real", "/api/suppliers/s-real", "/api/workers/w-real", "/api/production-orders/po-real", "/api/products/p-real"]) {
    const r = await call("GET", path, { jar: office });
    assert.ok(!r.text.includes(SECRET), `${path}: ${r.text.slice(0, 200)}`);
    assert.ok(r.status >= 400, `${path} answered ${r.status}`);
  }
});

test("what the reviewer writes lands in the copy only", async () => {
  const before = await count("public.customers");
  const copyBefore = await count("review.customers");
  const made = await call("POST", "/api/customers", { jar: office, body: { code: "300-DEMO", name: "Demo Added By Reviewer", creditTerms: "NET30" } });
  assert.ok(made.status < 300, made.text);
  assert.equal(await count("public.customers"), before);
  assert.equal(await count("review.customers"), copyBefore + 1);
  await call("PUT", "/api/customers/c-real", { jar: office, body: { name: "changed" } });
  await call("DELETE", "/api/customers/c-real", { jar: office });
  assert.equal((await rows("SELECT name FROM public.customers WHERE id = 'c-real'"))[0].name, `${SECRET} Customer`);
});

test("a real sign-in is refused by the copy, and the copy's by the real side", async () => {
  const bare = office.get("hookka_session").slice(3);
  const barePhone = phone["x-worker-token"].slice(3);
  // Review credentials with the mark taken off reach the real side and mean nothing there.
  assert.equal((await call("GET", "/api/customers", { headers: { authorization: `Bearer ${bare}` } })).status, 401);
  assert.equal((await call("GET", "/api/worker/today", { headers: { "x-worker-token": barePhone } })).status, 401);
  // Real credentials marked by hand reach the copy and mean nothing there.
  assert.equal((await call("GET", "/api/customers", { headers: { authorization: "Bearer rv_office-test-session" } })).status, 401);
  assert.equal((await call("GET", "/api/worker/today", { headers: { "x-worker-token": "rv_real-phone-token" } })).status, 401);
  // Handed to the copy unmarked, they are dropped before the app sees them.
  const direct = await serve(new Request(`${ORIGIN}/api/customers`, { headers: { authorization: "Bearer office-test-session" } }), reviewEnvVars, {});
  assert.equal(direct.status, 401);
  // And the real side still works for real staff.
  const staff = await call("GET", "/api/customers", { headers: { authorization: "Bearer office-test-session" } });
  assert.equal(staff.status, 200);
  assert.ok(staff.text.includes(SECRET) && !staff.text.includes("Sample Living"));
});

test("one shared key-value store never serves one side's answer to the other", async () => {
  const staff = await call("GET", "/api/customers", { headers: { authorization: "Bearer office-test-session" } });
  const reviewer = await call("GET", "/api/customers", { jar: office });
  assert.ok(staff.text.includes(SECRET));
  assert.ok(!reviewer.text.includes(SECRET));
  assert.ok([...kv.map.keys()].some((k) => k.startsWith("review:")), [...kv.map.keys()].join(" "));
});

test("the reviewer uploads a file and reads it back from the copy's own bucket", async () => {
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
  const form = new FormData();
  form.set("file", new File([bytes], "demo.png", { type: "image/png" }));
  form.set("resourceType", "announcement");
  form.set("resourceId", "rv-ann-1");
  const headers = { cookie: [...office].map(([k, v]) => `${k}=${v}`).join("; "), "x-csrf-token": office.get("hookka_csrf") };
  const send = (request) => onRequest({ request, env: liveEnv, waitUntil() {} });
  const up = await send(new Request(`${ORIGIN}/api/files`, { method: "POST", headers, body: form }));
  const made = await up.json();
  assert.ok(up.status < 300, JSON.stringify(made));
  assert.equal(bucket.held.size, 1);
  assert.equal(await count("public.file_assets"), 0);
  const id = made.data.id;
  const read = await send(new Request(`${ORIGIN}/api/files/${id}/stream`, { headers }));
  assert.equal(read.status, 200);
  assert.equal((await read.arrayBuffer()).byteLength, bytes.length);
  // The phone follows a ticketed link with no header at all, only the review cookie.
  const links = await call("GET", `/api/worker/ann-files/links?ids=${id}`, { headers: phone });
  const media = await send(new Request(`${ORIGIN}${links.body.links[id]}`, { headers: { cookie: "hk_review=1" } }));
  assert.equal(media.status, 200);
});

test("changes arriving together cannot pass the copy's storage budget", async () => {
  const { chargeWrite } = await import("../../src/api/lib/review-app.ts");
  const url = asReviewRole();
  const [{ bytes: before }] = await admin.unsafe("SELECT coalesce(max(bytes), 0)::int AS bytes FROM review.review_write_budget");
  assert.ok(before > 0, "the reviewer's earlier writes were counted");
  const got = await Promise.all(Array.from({ length: 8 }, () => chargeWrite(url, 1000, before + 3000)));
  assert.equal(got.filter(Boolean).length, 3);
  assert.equal(await chargeWrite(url, -1000, before + 3000), true);
  assert.equal(await chargeWrite(url, 1000, before + 3000), true);
  assert.equal(await chargeWrite(url, 1, before + 3000), false);
});

test("outside calls stay shut for the reviewer", async () => {
  for (const [method, path] of [["POST", "/api/internal/email/flush"], ["GET", "/api/mcp"], ["GET", "/api/admin/health"], ["GET", "/api/auth/oauth/google/start"]]) {
    const r = await call(method, path, { jar: office });
    assert.equal(r.status, 403, `${path}: ${r.status}`);
  }
});

test("screens with no service in the copy answer from the stand-ins, on the review schema", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("outside call"); };
  const jar = new Map(office);
  const ok = async (method, path, body, status = 200) => {
    const r = await call(method, path, { jar, body });
    assert.equal(r.status, status, `${method} ${path}: ${r.status} ${r.text.slice(0, 300)}`);
    return r.body;
  };
  try {
    assert.ok((await ok("GET", "/api/meetings/bootstrap")).rooms.length);
    assert.equal((await ok("GET", "/api/meetings/mine")).meetings.length, 3);
    const booked = await ok("POST", "/api/meetings/meetings", { title: "Demo booking", start: "2027-01-05T02:00:00.000Z", end: "2027-01-05T03:00:00.000Z", roomId: 1 }, 201);
    assert.equal((await ok("GET", `/api/meetings/meetings/${booked.ids[0]}`)).meeting.title, "Demo booking");

    assert.equal((await ok("GET", "/api/it-support/tickets")).data.tickets.length, 2);
    await ok("GET", "/api/it-support/tickets/DEMO-1");

    await ok("GET", "/api/mail-center/visibility");
    const inbox = await ok("GET", "/api/mail-center/threads");
    assert.match(JSON.stringify(inbox), /Sample enquiry about a sofa set/);
    await ok("GET", "/api/mail-center/threads/demo-thread-1");
    const extra = { bcc: ["hidden@store-review.invalid"], attachments: [{ filename: "demo.png", contentBase64: "eHl6" }] };
    await ok("POST", "/api/mail-center/threads/demo-thread-1/reply", { text: "Demo reply", ...extra });
    const sent = await ok("POST", "/api/mail-center/compose", { to: ["someone@store-review.invalid"], subject: "Demo", text: "Demo message", ...extra }, 201);
    assert.match(JSON.stringify(await ok("GET", `/api/mail-center/threads/${sent.threadId}`)), /Demo message/);
    for (const thread of [sent.threadId, "demo-thread-1"]) {
      const out = (await ok("GET", `/api/mail-center/threads/${thread}`)).messages.find((m) => m.direction === "outbound");
      assert.deepEqual(out.bccAddresses, extra.bcc);
      assert.deepEqual(out.attachments.map((a) => a.filename), ["demo.png"]);
    }
    assert.equal((await rows("SELECT count(*)::int AS n FROM review.email_messages WHERE direction = 'outbound'"))[0].n, 2);

    for (const name of ["kpis", "by-endpoint", "slow-times", "github-runs"]) assert.equal((await ok("GET", `/api/admin/health/${name}`)).success, true);
    await ok("GET", "/api/admin/health/rest-page-ceiling", undefined, 403);

    assert.match((await call("POST", "/api/assistant/chat", { jar, body: { messages: [] } })).text, /Demo answer: /);
    assert.equal((await ok("GET", "/api/mcp-admin/me/approvals")).data.approvals.length, 2);
    await ok("POST", "/api/mcp-admin/me/approvals/demo-approval-1/approve", {});
    assert.equal((await ok("GET", "/api/mcp-admin/me/approvals/count")).data.waiting, 1);
    assert.equal((await ok("GET", "/api/mcp-admin/me")).data.connections.length, 1);
    await ok("POST", "/api/mcp-admin/me/revoke", { tokenId: "demo-connection-1" });
    assert.equal((await ok("GET", "/api/mcp-admin/me")).data.connections.length, 0);

    assert.equal((await ok("POST", "/api/scan-po/extract", {})).data.samples[0].extracted.customerPO, "DEMO-PO-1001");

    await ok("GET", "/api/scan-queue/batch/demo-batch"); // the app makes its queue table
    await rows(`INSERT INTO review.scan_queue (id, batch_id, kind, status, file_hash, file_name, mime_type, file_size, org_id, created_by, created_at)
                VALUES ('demo-row-1', 'demo-batch', 'po', 'queued', 'x', 'demo.pdf', 'application/pdf', 1, 'hookka', 'demo', '2027-01-01T00:00:00Z')`);
    assert.equal((await ok("POST", "/api/scan-queue/batch/demo-batch/work")).data.drained, true);
    const read = (await ok("GET", "/api/scan-queue/batch/demo-batch")).data.items[0];
    assert.equal(read.status, "done");
    assert.equal(read.rawJson.pos[0].customerPO, "DEMO-PO-1001");

    const ann = (await ok("POST", "/api/announcements", { title: "Demo notice", body: "Hello" }, 201)).data.id;
    assert.match((await rows(`SELECT translations::text AS t FROM review.announcements WHERE id = '${ann}'`))[0].t, /Demo Malay translation/);

    // A lower role is refused here as the live route refuses it.
    const [{ id, role }] = await rows("SELECT id, role FROM review.users WHERE email = 'reviewer@store-review.invalid'");
    await rows(`UPDATE review.users SET role = 'READ_ONLY' WHERE id = '${id}'`);
    kv.map.clear();
    try {
      for (const path of ["/api/mail-center/compose", "/api/scan-po/extract", "/api/scan-finance/extract"]) {
        const refused = await call("POST", path, { jar, body: {} });
        assert.equal(refused.status, 403, `${path}: ${refused.text.slice(0, 300)}`);
        assert.ok(refused.body.missingPermission, refused.text);
      }
    } finally {
      await rows(`UPDATE review.users SET role = '${role}' WHERE id = '${id}'`);
      kv.map.clear();
    }

    // No session, no CSRF pair: refused before anything is kept.
    assert.equal((await call("GET", "/api/meetings/mine", { jar: new Map([["hk_review", "1"]]) })).status, 401);
    const noCsrf = new Map(jar);
    noCsrf.delete("hookka_csrf");
    assert.equal((await call("POST", "/api/meetings/notifications/read", { jar: noCsrf })).status, 403);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a copy that cannot answer refuses; the real database is never tried", async () => {
  const jar = new Map(office);
  for (const binding of [
    { fetch: async () => { throw new Error("gone"); } },
    { fetch: (r) => reviewHandler(app)(r, { ...reviewEnvVars, HYPERDRIVE: undefined }, {}) },
    // Pointed at the real database's login: the guard refuses.
    { fetch: (r) => reviewHandler(app)(r, { ...reviewEnvVars, HYPERDRIVE: liveEnv.HYPERDRIVE }, {}) },
    { fetch: (r) => reviewHandler(app)(r, { ...reviewEnvVars, HYPERDRIVE: { connectionString: asReviewRole().replace(DB_PASSWORD, "wrong").replace("hookka_review", "nobody_there") } }, {}) },
  ]) {
    const r = await call("GET", "/api/customers", { jar, env: { ...liveEnv, REVIEW_APP: binding } });
    assert.equal(r.status, 503, r.text);
    assert.ok(!r.text.includes(SECRET));
  }
});

test("a grant that opens a real table stops the copy from serving", async () => {
  await rows("GRANT SELECT (name) ON public.customers TO PUBLIC");
  try {
    const r = await call("GET", "/api/customers", { jar: new Map(office), env: { ...liveEnv, REVIEW_APP: { fetch: (q) => reviewHandler(app)(q, reviewEnvVars, {}) } } });
    assert.equal(r.status, 503, r.text);
  } finally {
    await rows("REVOKE SELECT (name) ON public.customers FROM PUBLIC");
  }
});

test("without the binding, a reviewer's sign-in is just an unknown account on the real side", async () => {
  const env = { ...liveEnv, REVIEW_APP: undefined };
  const r = await call("POST", "/api/auth/login", { env, body: { email: "reviewer@store-review.invalid", password: PASSWORD } });
  assert.equal(r.status, 401, r.text);
  assert.equal((await call("POST", "/api/worker-auth/login", { env, body: { empNo: "REVIEW01", pin: "246810" } })).status, 401);
});

test("a rebuild follows a new column and keeps the reviewer's password and PIN", async () => {
  await rows(`ALTER TABLE public.customers ADD COLUMN added_later text DEFAULT 'x'`);
  const again = await buildReviewCopy(admin, { appUrl: ORIGIN });
  assert.equal(again.rebuilt, true);
  assert.equal(again.inviteUrl, null);
  assert.equal(again.pinToSet, false);
  assert.equal((await rows("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'review' AND table_name = 'customers' AND column_name = 'added_later'"))[0].n, 1);
  const jar = new Map();
  assert.equal((await call("POST", "/api/auth/login", { jar, body: { email: "reviewer@store-review.invalid", password: PASSWORD } })).status, 200);
  const worker = await call("POST", "/api/worker-auth/login", { body: { empNo: "REVIEW01", pin: "246810" } });
  assert.equal(worker.status, 200, worker.text);
});

test("the copy refuses to serve beside a view somebody else put in it", async () => {
  await rows("CREATE VIEW review.peek AS SELECT name FROM public.customers");
  try {
    const r = await call("GET", "/api/customers", { jar: new Map(office), env: { ...liveEnv, REVIEW_APP: { fetch: (q) => reviewHandler(app)(q, reviewEnvVars, {}) } } });
    assert.equal(r.status, 503, r.text);
  } finally {
    await rows("DROP VIEW review.peek");
  }
});

test("a view or function that reaches another schema stops the build, whatever the schema is called", async () => {
  await rows(`CREATE SCHEMA ledger_side; CREATE TABLE ledger_side.figures (n int); GRANT USAGE ON SCHEMA ledger_side TO PUBLIC; GRANT SELECT ON ledger_side.figures TO PUBLIC`);
  const customers = await count("review.customers");
  for (const [make, drop] of [
    ["CREATE VIEW public.reaches AS SELECT n FROM ledger_side.figures", "DROP VIEW public.reaches"],
    ["CREATE FUNCTION public.reaches() RETURNS int LANGUAGE plpgsql AS 'BEGIN RETURN (SELECT count(*) FROM ledger_side.figures); END'", "DROP FUNCTION public.reaches()"],
    ["CREATE FUNCTION public.reaches() RETURNS int LANGUAGE sql SET search_path = ledger_side AS 'SELECT 1'", "DROP FUNCTION public.reaches()"],
  ]) {
    await rows(make);
    await rows(`ALTER ${make.includes("VIEW") ? "VIEW public.reaches" : "FUNCTION public.reaches()"} OWNER TO ${ADMIN_ROLE}`);
    try {
      await assert.rejects(buildReviewCopy(admin, {}), /reaches outside: .*ledger_side/, make);
      assert.equal(await count("review.customers"), customers, "the copy that was there is untouched");
    } finally {
      await rows(drop);
    }
  }
  await rows("DROP SCHEMA ledger_side CASCADE");
});

test("the review login is held to a few connections and short waits", async () => {
  const [role] = await rows("SELECT rolconnlimit AS n, rolconfig::text AS config FROM pg_roles WHERE rolname = 'hookka_review'");
  assert.equal(role.n, 10);
  assert.match(role.config, /statement_timeout=15s/);
  assert.match(role.config, /lock_timeout=3s/);
});

test("a schema of that name made by someone else is left alone", async () => {
  await rows("COMMENT ON SCHEMA review IS 'something else'");
  try {
    await assert.rejects(buildReviewCopy(admin, {}), /did not make it/);
    assert.ok((await count("review.customers")) > 0);
  } finally {
    await rows("COMMENT ON SCHEMA review IS 'hookka store-review copy'");
  }
});

// ---------------------------------------------------------------------------
// The owner's one command, `setup-review-copy.mjs --prompt`, as a process of its
// own with its answers piped in and a stand-in for wrangler. Last in this file:
// it rebuilds the copy and changes the review login's password.
// ---------------------------------------------------------------------------
const cfDir = mkdtempSync(join(tmpdir(), "review-prompt-test-"));
const setupDir = join(cfDir, "private");
const cloudflare = () => JSON.parse(readFileSync(join(cfDir, "cloudflare.json"), "utf8"));
const setCloudflare = (patch) => writeFileSync(join(cfDir, "cloudflare.json"), JSON.stringify({ ...cloudflare(), ...patch }));
const creates = () => cloudflare().calls.map((c) => c.command).filter((c) => / (create|add)$/.test(c));
const verifier = async () => (await rows("SELECT rolpassword AS p FROM pg_authid WHERE rolname = 'hookka_review'"))[0]?.p;

async function runPrompt(answers, args = [], dir = setupDir) {
  setCloudflare({ calls: [] });
  const child = spawn(process.execPath, ["--import", "tsx/esm", "scripts/setup-review-copy.mjs", "--prompt", ...args], {
    env: { ...process.env, REVIEW_SETUP_DIR: dir, REVIEW_WRANGLER_CLI: join(process.cwd(), "tests/pg/_fake-wrangler.cjs"), FAKE_CF_DIR: cfDir, CLOUDFLARE_ACCOUNT_ID: "" },
  });
  let said = "";
  child.stdout.on("data", (d) => (said += d));
  child.stderr.on("data", (d) => (said += d));
  child.stdin.end(answers.join("\n") + "\n");
  const status = await new Promise((done) => child.on("close", done));
  return { status, said };
}

/** Every password wrangler was given, and proof none of them can be seen. */
function assertUnseen(said) {
  for (const call of cloudflare().calls) {
    const at = call.args.indexOf("--connection-string");
    if (at < 0) continue;
    const password = new URL(call.args[at + 1]).password;
    assert.match(password, /^[A-Za-z0-9]{32}$/);
    assert.ok(!said.includes(password), "the password was printed");
    assert.ok(!call.visible.includes(password), "the password was on the command line");
  }
  assert.ok(!said.includes(DB_PASSWORD), "the admin password was printed");
  assert.doesNotMatch(said, /\/invite\/|postgres(ql)?:\/\//);
}

before(() => writeFileSync(join(cfDir, "cloudflare.json"), JSON.stringify({ hyperdrives: [{ id: "b0fc9d10217c42bfa793b050d1abed65", name: "live" }], kv: [], buckets: [], calls: [] })));
after(() => rmSync(cfDir, { recursive: true, force: true }));

test("--prompt changes nothing without the confirm words, or without the right Cloudflare sign-in", async () => {
  const before = await verifier();
  const stopped = await runPrompt([asAdminRole(), "yes"]);
  assert.equal(stopped.status, 1, stopped.said);
  assert.match(stopped.said, /not confirmed\. Nothing was changed/);
  assert.deepEqual(creates(), []);

  setCloudflare({ signedOut: true });
  const out = await runPrompt([asAdminRole(), "BUILD-REVIEW-COPY", "yes"]);
  setCloudflare({ signedOut: false });
  assert.equal(out.status, 1, out.said);
  assert.match(out.said, /npx wrangler login[\s\S]*Nothing was changed/);
  assert.equal(await verifier(), before);

  const pooled = await runPrompt([asAdminRole().replace(/:\d+\//, ":6543/")]);
  assert.match(pooled.said, /transaction pooler[\s\S]*Nothing was changed/);
});

test("--prompt stopping half way keeps what it made, and the next run finishes", async () => {
  setCloudflare({ fail: "hyperdrive create" });
  const first = await runPrompt([asAdminRole(), "BUILD-REVIEW-COPY", "yes"], ["--reset-reviewer"]);
  setCloudflare({ fail: null });
  assert.equal(first.status, 1, first.said);
  assert.match(first.said, /hyperdrive create[\s\S]*Run the same command again/);
  assert.deepEqual(creates(), ["kv namespace create", "r2 bucket create", "r2 bucket lifecycle add", "hyperdrive create"]);
  assertUnseen(first.said);

  const file = join(setupDir, "sign-in.txt");
  assert.ok(first.said.includes(file), first.said);
  assert.equal(statSync(setupDir).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.match(readFileSync(file, "utf8"), /\/invite\/rv_[\s\S]*enter \d{4} as the phone/);

  const second = await runPrompt([asAdminRole(), "BUILD-REVIEW-COPY", "yes"]);
  assert.equal(second.status, 0, second.said);
  assert.deepEqual(creates(), ["hyperdrive create"]);
  assertUnseen(second.said);
  assert.match(second.said, new RegExp(`HYPERDRIVE id:\\s+${"c".repeat(32)}\\n\\s+SESSION_CACHE id:\\s+${"d".repeat(32)}`));
  const cf = cloudflare();
  const made = cf.hyperdrives.find((h) => h.name === "hookka-erp-review");
  assert.equal(made.login, "hookka_review", "the password wrangler got signs the login in");
  const call = cf.calls.find((c) => c.command === "hyperdrive create");
  assert.ok(call.args.includes("--caching-disabled"));
  assert.equal(call.args[call.args.indexOf("--origin-connection-limit") + 1], "5");
  assert.equal(call.account, "b".repeat(32), "made in the account that runs the live site");
  assert.deepEqual(cf.buckets, [{ name: "hookka-review-files", rules: ["expire-14-days"] }]);
  const toml = readFileSync("review-worker/wrangler.toml", "utf8");
  assert.ok(toml.includes('bucket_name = "hookka-review-files"'));
});

test("--prompt run again rebuilds the copy and leaves the password and Cloudflare alone", async () => {
  const before = await verifier();
  const again = await runPrompt([asAdminRole(), "BUILD-REVIEW-COPY"]);
  assert.equal(again.status, 0, again.said);
  assert.match(again.said, /Rebuilt/);
  assert.deepEqual(creates(), []);
  assert.equal(await verifier(), before);
});

test("--prompt never reuses or changes a Cloudflare piece it did not make", async () => {
  const elsewhere = join(cfDir, "another-computer");
  const before = await verifier();
  const rebuilt = await runPrompt([asAdminRole(), "BUILD-REVIEW-COPY"], [], elsewhere);
  assert.equal(rebuilt.status, 0, rebuilt.said);
  assert.match(rebuilt.said, /were not made by this script[\s\S]*Hyperdrive config hookka-erp-review/);
  assert.deepEqual(creates(), []);
  assert.equal(await verifier(), before);

  // And with no review login in the database, it is somebody else's: stop.
  await rows("DROP SCHEMA review CASCADE; DROP OWNED BY hookka_review; DROP ROLE hookka_review");
  const refused = await runPrompt([asAdminRole(), "BUILD-REVIEW-COPY"], [], elsewhere);
  assert.equal(refused.status, 1, refused.said);
  assert.match(refused.said, /cannot be its own\. Nothing was changed/);
  assert.equal(await verifier(), undefined);
});

// ---------------------------------------------------------------------------
// The normal way, `--ci`, as .github/workflows/review-copy.yml runs it: its
// inputs from the environment, the stand-in wrangler, a stand-in for the two
// Cloudflare API calls, and a log that must give nothing away.
// ---------------------------------------------------------------------------
const CI_PASSWORD = "Sample-Appraiser-Phrase-5521";
const CI_PIN = "913572";
const tokenMay = { hyperdrive: "write", kv: "write", r2: "write" };
let api, apiUrl;
const posted = [];

before(async () => {
  api = createServer((req, res) => {
    const kind = req.url.includes("/hyperdrive/") ? "hyperdrive" : req.url.includes("/kv/") ? "kv" : "r2";
    const send = (status, body = {}) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    const may = tokenMay[kind];
    if (may === "none") return send(403);
    if (req.method === "POST") {
      let text = "";
      req.on("data", (d) => (text += d));
      req.on("end", () => { posted.push(text); send(may === "write" ? 400 : 403); });
      return;
    }
    const id = /hyperdrive\/configs\/([0-9a-f]{32})$/.exec(req.url)?.[1];
    if (!id) return send(200, { result: [] });
    const config = cloudflare().hyperdrives.find((h) => h.id === id);
    send(config ? 200 : 404, { result: config && { origin: { user: new URL(config.url).username, host: "db.invalid" }, caching: { disabled: true } } });
  });
  await new Promise((done) => api.listen(0, "127.0.0.1", done));
  apiUrl = `http://127.0.0.1:${api.address().port}`;
});
after(() => api?.close());

async function runCi(args = [], env = {}) {
  setCloudflare({ calls: [] });
  const child = spawn(process.execPath, ["--import", "tsx/esm", "scripts/setup-review-copy.mjs", "--ci", ...args], {
    env: {
      ...process.env, GITHUB_ACTIONS: "true", REVIEW_WRANGLER_CLI: join(process.cwd(), "tests/pg/_fake-wrangler.cjs"), FAKE_CF_DIR: cfDir, REVIEW_CF_API: apiUrl,
      CLOUDFLARE_API_TOKEN: "invented-token-value", CLOUDFLARE_ACCOUNT_ID: "b".repeat(32), REVIEW_ADMIN_DATABASE_URL: asAdminRole(),
      REVIEW_OFFICE_PASSWORD: CI_PASSWORD, REVIEW_WORKER_PIN: CI_PIN, REVIEW_KV_ID: "", REVIEW_BUCKET_MADE: "false", REVIEW_SETUP_DIR: "", ...env,
    },
  });
  let said = "";
  child.stdout.on("data", (d) => (said += d));
  child.stderr.on("data", (d) => (said += d));
  const status = await new Promise((done) => child.on("close", done));
  // What the runner shows: a mask command is taken out of the log.
  const shown = said.split("\n").filter((l) => !l.startsWith("::add-mask::")).join("\n");
  const masked = said.split("\n").filter((l) => l.startsWith("::add-mask::")).map((l) => l.slice(12));
  const passwords = cloudflare().calls.flatMap((c) => (c.args.includes("--connection-string") ? [new URL(c.args[c.args.indexOf("--connection-string") + 1]).password] : []));
  for (const secret of [CI_PASSWORD, CI_PIN, DB_PASSWORD, "localhost", "127.0.0.1", ADMIN_ROLE, "reviewer@store-review.invalid", "invented-token-value", "b".repeat(32), ...passwords]) {
    assert.ok(!shown.includes(secret), `printed: ${secret.slice(0, 4)}...\n${shown}`);
  }
  assert.doesNotMatch(shown, /\/invite\/|postgres(ql)?:\/\//);
  for (const password of passwords) {
    assert.ok(masked.includes(password), "the new password was not masked");
    for (const call of cloudflare().calls) assert.ok(!call.visible.includes(password), "the password was on the command line");
  }
  return { status, shown };
}
const APPLY = ["--apply", "--confirm", "BUILD-REVIEW-COPY"];
const fresh = async () => {
  await rows("DROP SCHEMA IF EXISTS review CASCADE");
  if (await verifier()) await rows("DROP OWNED BY hookka_review; DROP ROLE hookka_review");
  setCloudflare({ hyperdrives: [{ id: "b0fc9d10217c42bfa793b050d1abed65", name: "live" }], kv: [], buckets: [], fail: null });
};

// Through the login and password the Hyperdrive config was given, as the deployed Worker would.
async function signsIn() {
  const given = new URL(cloudflare().hyperdrives.at(-1).url);
  const url = new URL(asReviewRole());
  url.password = given.password;
  const before = reviewEnvVars.HYPERDRIVE;
  reviewEnvVars.HYPERDRIVE = { connectionString: url.href };
  try {
    const jar = new Map();
    const office = await call("POST", "/api/auth/login", { jar, body: { email: "reviewer@store-review.invalid", password: CI_PASSWORD } });
    assert.equal(office.status, 200, office.text);
    const worker = await call("POST", "/api/worker-auth/login", { body: { empNo: "REVIEW01", pin: CI_PIN } });
    assert.equal(worker.status, 200, worker.text);
  } finally {
    reviewEnvVars.HYPERDRIVE = before;
  }
}

test("--ci plans by default, and changes nothing without the words, the secrets or the token's rights", async () => {
  await fresh();
  const plan = await runCi();
  assert.equal(plan.status, 0, plan.shown);
  assert.match(plan.shown, /to make[\s\S]*PLAN ONLY, nothing was changed/);
  assert.match(plan.shown, /Hyperdrive write, KV write, R2 write/);

  for (const [args, env, why] of [
    [["--apply"], {}, /confirm words/],
    [APPLY, { REVIEW_WORKER_PIN: "" }, /not set: REVIEW_WORKER_PIN/],
    [APPLY, { REVIEW_OFFICE_PASSWORD: "short" }, /at least 12 characters/],
    [APPLY, { REVIEW_WORKER_PIN: "1234567" }, /exactly 6 digits/],
    [APPLY, { GITHUB_ACTIONS: "" }, /GitHub workflow/],
    [APPLY, { CLOUDFLARE_ACCOUNT_ID: "a".repeat(32) }, /not the one that runs/],
  ]) {
    const r = await runCi(args, env);
    assert.equal(r.status, 1, r.shown);
    assert.match(r.shown, why);
  }
  for (const [kind, may, why] of [["hyperdrive", "read", /needs "Hyperdrive: Edit"/], ["kv", "none", /needs "Workers KV Storage: Edit"[\s\S]*kv_id/], ["r2", "read", /needs "Workers R2 Storage: Edit"[\s\S]*bucket_made/]]) {
    tokenMay[kind] = may;
    const r = await runCi(APPLY);
    tokenMay[kind] = "write";
    assert.equal(r.status, 1, r.shown);
    assert.match(r.shown, why);
    assert.match(r.shown, /Nothing was changed/);
  }
  assert.equal(await verifier(), undefined);
  assert.deepEqual(creates(), []);
  assert.deepEqual([...new Set(posted)], ["{}"], "the probe asks for nothing to be made");
});

test("--ci builds, sets both sign-ins, reads back, and a second and third run change nothing else", async () => {
  await fresh();
  setCloudflare({ fail: "hyperdrive create" });
  const half = await runCi(APPLY);
  assert.equal(half.status, 1, half.shown);
  assert.match(half.shown, /database copy is built[\s\S]*safe/);
  setCloudflare({ fail: null });

  const first = await runCi(APPLY);
  assert.equal(first.status, 0, first.shown);
  assert.deepEqual(creates(), ["hyperdrive create"]);
  assert.match(first.shown, /Read back on a new connection/);
  assert.match(first.shown, new RegExp(`HYPERDRIVE id:\\s+${"c".repeat(32)}`));
  assert.equal(cloudflare().hyperdrives.at(-1).login, "hookka_review");
  assert.equal(await count("review.user_invites"), 0);
  await signsIn();

  const before = await verifier();
  const again = await runCi(APPLY);
  assert.equal(again.status, 0, again.shown);
  assert.match(again.shown, /Rebuilt/);
  assert.deepEqual(creates(), []);
  assert.equal(await verifier(), before);
  await signsIn();

  // A rebuild needs no Cloudflare right at all once everything is recorded.
  Object.assign(tokenMay, { hyperdrive: "none", kv: "none", r2: "none" });
  const bare = await runCi(APPLY);
  Object.assign(tokenMay, { hyperdrive: "write", kv: "write", r2: "write" });
  assert.equal(bare.status, 0, bare.shown);
  assert.equal(await verifier(), before);
});

test("--ci takes a KV namespace and a bucket made from the Mac, and only on the dispatcher's word", async () => {
  await fresh();
  const kv = "e".repeat(32);
  setCloudflare({ kv: [{ id: kv, title: "hookka-review-sessions" }], buckets: [{ name: "hookka-review-files", rules: ["expire-14-days"] }] });
  const unsaid = await runCi(APPLY);
  assert.equal(unsaid.status, 1, unsaid.shown);
  assert.match(unsaid.shown, /no record that this setup made them[\s\S]*Nothing was changed/);
  const wrong = await runCi(APPLY, { REVIEW_KV_ID: "f".repeat(32), REVIEW_BUCKET_MADE: "true" });
  assert.match(wrong.shown, /kv_id is not the id/);
  assert.equal(await verifier(), undefined);

  Object.assign(tokenMay, { kv: "read", r2: "none" });
  const taken = await runCi(APPLY, { REVIEW_KV_ID: kv, REVIEW_BUCKET_MADE: "true" });
  Object.assign(tokenMay, { kv: "write", r2: "write" });
  assert.equal(taken.status, 0, taken.shown);
  assert.deepEqual(creates(), ["hyperdrive create"]);
  assert.match(taken.shown, new RegExp(`SESSION_CACHE id:\\s+${kv}`));

  // The record is kept: the next run needs no inputs.
  const next = await runCi(APPLY);
  assert.equal(next.status, 0, next.shown);
  assert.deepEqual(creates(), []);
});

test("a token that may not make the Hyperdrive config: the Mac makes it, and later runs keep it", async () => {
  await fresh();
  const dir = join(cfDir, "from-mac");
  const log = join(cfDir, "gh-mac.log");
  const gh = join(cfDir, "gh-mac.cjs");
  writeFileSync(gh, `const fs=require("node:fs");fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({args:process.argv.slice(2),value:process.argv[3]==="set"?fs.readFileSync(0,"utf8"):null})+"\\n")`);
  const mac = (...args) => spawnSync(process.execPath, ["--import", "tsx/esm", "scripts/review-hyperdrive-from-mac.mjs", ...args], {
    env: { ...process.env, REVIEW_SETUP_DIR: dir, REVIEW_GH: gh, REVIEW_WRANGLER_CLI: join(process.cwd(), "tests/pg/_fake-wrangler.cjs"), FAKE_CF_DIR: cfDir, FAKE_LIVE_URL: asAdminRole(), CLOUDFLARE_ACCOUNT_ID: "b".repeat(32) }, encoding: "utf8",
  });
  const told = () => readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
  assert.match(mac().stdout, /PLAN ONLY/);
  assert.equal(mac("--create").status, 1, "no password yet");
  assert.equal(mac("--password").status, 0);
  const said = mac("--password");
  const [one, two] = told();
  const secret = one.value;
  assert.equal(one.value, two.value, "a second run stores the same password");
  assert.match(secret, /^[A-Za-z0-9]{32}$/);
  assert.equal(statSync(join(dir, "login-password")).mode & 0o777, 0o600);

  tokenMay.hyperdrive = "none";
  try {
    const early = await runCi(APPLY, { REVIEW_DB_PASSWORD: secret, REVIEW_HYPERDRIVE_ID: "c".repeat(32) });
    assert.match(early.shown, /does not exist yet[\s\S]*Nothing was changed/);
    const built = await runCi(APPLY, { REVIEW_DB_PASSWORD: secret });
    assert.equal(built.status, 0, built.shown);
    assert.ok(!built.shown.includes(secret));
    assert.match(built.shown, /still to make from the Mac/);
    assert.deepEqual(creates(), ["kv namespace create", "r2 bucket create", "r2 bucket lifecycle add"]);

    const made = mac("--create");
    assert.equal(made.status, 0, made.stderr);
    assert.match(made.stdout, new RegExp(`HYPERDRIVE id: ${"c".repeat(32)}`));
    assert.match(mac("--create").stdout, /already there, kept/);
    assert.equal(cloudflare().hyperdrives.at(-1).login, "hookka_review");
    for (const out of [said, made]) assert.ok(!(out.stdout + out.stderr).includes(secret));
    for (const c of cloudflare().calls) assert.ok(!c.visible.includes(secret), "the password was on the command line");
    await signsIn();

    const before = await verifier();
    const recorded = await runCi(APPLY, { REVIEW_DB_PASSWORD: secret, REVIEW_HYPERDRIVE_ID: "c".repeat(32) });
    assert.equal(recorded.status, 0, recorded.shown);
    const later = await runCi(APPLY);
    assert.equal(later.status, 0, later.shown);
    assert.match(later.shown, /Hyperdrive config hookka-erp-review: made earlier, kept/);
    assert.equal(await verifier(), before, "the login's password stays");
    await signsIn();
  } finally {
    tokenMay.hyperdrive = "write";
  }
  assert.equal(mac("--done").status, 0);
  assert.deepEqual(told().at(-1).args.slice(0, 3), ["secret", "delete", "REVIEW_DB_PASSWORD"]);
  assert.throws(() => statSync(join(dir, "login-password")));
});

test("the sign-in secrets reach gh on standard input and a private file, never the screen", () => {
  const dir = join(cfDir, "signin");
  const gh = join(cfDir, "gh.cjs");
  writeFileSync(gh, `const fs=require("node:fs");fs.appendFileSync(${JSON.stringify(join(cfDir, "gh.log"))},JSON.stringify({args:process.argv.slice(2),value:fs.readFileSync(0,"utf8")})+"\\n")`);
  const run = (...args) => spawnSync(process.execPath, ["--import", "tsx/esm", "scripts/review-signin-secrets.mjs", ...args], { env: { ...process.env, REVIEW_SETUP_DIR: dir, REVIEW_GH: gh }, encoding: "utf8" });
  const plan = run();
  assert.match(plan.stdout, /PLAN ONLY/);
  const first = run("--apply");
  assert.equal(first.status, 0, first.stderr);
  assert.equal(run("--apply").status, 0);
  const calls = readFileSync(join(cfDir, "gh.log"), "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(calls.map((c) => c.args[2]), ["REVIEW_OFFICE_PASSWORD", "REVIEW_WORKER_PIN", "REVIEW_OFFICE_PASSWORD", "REVIEW_WORKER_PIN"]);
  assert.equal(calls[0].value, calls[2].value, "a second run stores the same sign-in");
  assert.match(calls[1].value, /^\d{6}$/);
  for (const c of calls) {
    assert.ok(!first.stdout.includes(c.value) && !c.args.includes(c.value));
    assert.ok(readFileSync(join(dir, "store-sign-in.txt"), "utf8").includes(c.value));
  }
  assert.equal(statSync(join(dir, "store-sign-in.txt")).mode & 0o777, 0o600);
});
