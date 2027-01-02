// Work nobody is watching: each light says what was compared, never shows green for
// something that was not measured, and red is for people who cannot work now.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { mapKv } from "./_map-kv.mjs";
import { buildHealthReport } from "../src/api/lib/health-hub.ts";
import { jobChecks, officeHours, readJobSignals } from "../src/api/lib/health-jobs.ts";
import { noteJob, notePush, readJob } from "../src/api/lib/job-notes.ts";
import { resendNotices, tellConnectPasswordChanged, waitingNotices } from "../src/api/lib/connect-notify.ts";
import { sendMail } from "../src/api/lib/email.ts";
import { enqueueEmail, processOutbox } from "../src/api/lib/email-outbox.ts";
import { sweepStuckScans } from "../src/api/routes/scan-queue.ts";
import { mirrorNotMade } from "../src/api/lib/intercompany-mirror-create.ts";
import { computeHealthStatus } from "../src/lib/health-status.ts";
import { autoSentNote } from "../src/lib/mail-words.ts";
import { unreadScanWords } from "../src/api/lib/scan-reuse.ts";
import { recentTrouble } from "../src/lib/recent-trouble.ts";

const NOW = Date.parse("2026-12-26T04:00:00.000Z");
const ago = (hours) => new Date(NOW - hours * 3_600_000).toISOString();
const kvStore = () => {
  const kv = mapKv();
  return { ...kv, list: async ({ prefix }) => ({ keys: [...kv.held.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }) };
};
const ran = (hours, facts) => ({ at: ago(hours), since: ago(500), facts });
const good = () => ({
  mailIn: { note: ran(0.2), filesNotSaved: 0 },
  chatNotices: { waiting: 0, oldestMinutes: 0 },
  ledger: { note: ran(9), missing: 0 },
  backup: ran(9, { parts: 11, bytes: 4e8 }),
  push: { reminder: ran(4), today: { sent: 20, failed: 1 } },
  sister: { missing: 0 },
});
const light = (change, key) => jobChecks({ ...good(), ...change }, NOW).find((c) => c.key === key);

test("all six are green when everything was measured and is fine", () => {
  assert.deepEqual(jobChecks(good(), NOW).map((c) => c.status), Array(6).fill("ok"));
  assert.deepEqual(jobChecks(undefined, NOW), []);
});

test("what was not measured is never green, and a job that never reports turns yellow", () => {
  const empty = { mailIn: null, chatNotices: null, ledger: null, backup: null, push: null, sister: null };
  assert.ok(jobChecks(empty, NOW).every((c) => c.status === "warning" && c.value === "Not read"));
  const fresh = light({ backup: { at: null, since: ago(1) } }, "backup");
  assert.deepEqual([fresh.status, fresh.value], ["off", "Not measured"]);
  assert.equal(light({ backup: { at: null, since: ago(40) } }, "backup").status, "warning");
});

test("each light turns yellow for its own trouble", () => {
  assert.match(light({ mailIn: { note: ran(0), filesNotSaved: 2 } }, "mail_in").value, /2 files not saved/);
  assert.equal(light({ chatNotices: { waiting: 1, oldestMinutes: 20 } }, "chat_sign_out").status, "warning");
  assert.equal(light({ chatNotices: { waiting: 1, oldestMinutes: 3 } }, "chat_sign_out").status, "ok");
  assert.equal(light({ ledger: { note: ran(1), missing: 1 } }, "ledger").status, "warning");
  assert.equal(light({ ledger: { note: ran(40), missing: 0 } }, "ledger").status, "warning");
  assert.equal(light({ backup: ran(37) }, "backup").status, "warning");
  assert.equal(light({ push: { reminder: ran(21), today: { sent: 0, failed: 0 } } }, "phone_notices").status, "warning");
  assert.equal(light({ push: { reminder: ran(1), today: { sent: 2, failed: 9 } } }, "phone_notices").status, "warning");
  assert.equal(light({ push: "off" }, "phone_notices").status, "off");
  assert.equal(light({ sister: { missing: 1 } }, "sister_orders").status, "warning");
  assert.equal(light({ sister: "off" }, "sister_orders").status, "off");
});

test("a feature nobody ever switched on is no problem, whatever its age", () => {
  assert.deepEqual([light({ sister: "unused" }, "sister_orders")].map((c) => [c.status, c.value]), [["off", "Not in use"]]);
  assert.equal(light({ mailIn: "off" }, "mail_in").status, "off");
  const noReminder = light({ push: { reminder: null, today: { sent: 3, failed: 0 } } }, "phone_notices");
  assert.equal(noReminder.status, "ok");
  assert.match(noReminder.summary, /reminder is not set up/);
});

test("no email at night, over a weekend or on one holiday is normal; two office days without any is not", () => {
  const at = (last, now) => jobChecks({ ...good(), mailIn: { note: { at: last, since: last }, filesNotSaved: 0 } }, Date.parse(now)).find((c) => c.key === "mail_in");
  const thursday = "2026-12-31T09:28:00.000Z";
  assert.equal(at(thursday, "2027-01-01T01:00:00.000Z").status, "ok", "the next morning");
  const sunday = at(thursday, "2027-01-03T12:00:00.000Z");
  assert.deepEqual([sunday.status, sunday.value], ["ok", "Last email 3 days ago"], "a holiday and a weekend");
  assert.equal(at(thursday, "2027-01-04T09:00:00.000Z").status, "ok", "Monday 5 pm");
  assert.equal(at(thursday, "2027-01-05T02:00:00.000Z").status, "warning", "Tuesday 10 am");
  const never = (now) => jobChecks({ ...good(), mailIn: { note: { at: null, since: thursday }, filesNotSaved: 0 } }, Date.parse(now)).find((c) => c.key === "mail_in");
  assert.deepEqual([never("2027-01-02T00:00:00.000Z").status, never("2027-01-02T00:00:00.000Z").value], ["off", "Not measured"]);
  assert.equal(never("2027-01-05T02:00:00.000Z").status, "warning");
});

test("office hours are Monday to Friday, 9 am to 6 pm in Malaysia", () => {
  const hours = (a, b) => officeHours(Date.parse(a), Date.parse(b));
  assert.equal(hours("2027-01-04T00:00:00.000Z", "2027-01-04T12:00:00.000Z"), 9);
  assert.equal(hours("2027-01-04T02:00:00.000Z", "2027-01-04T03:30:00.000Z"), 1.5);
  assert.equal(hours("2027-01-01T16:00:00.000Z", "2027-01-03T16:00:00.000Z"), 0);
  assert.equal(hours("2027-01-04T03:00:00.000Z", "2027-01-04T02:00:00.000Z"), 0);
});

test("a mail somebody dealt with is no longer shown as a problem, and a closed upload not as a bad picture", () => {
  assert.deepEqual(autoSentNote({ status: "FAILED", lastError: "refused", open: true }), { text: "refused", open: true });
  assert.equal(autoSentNote({ status: "FAILED", lastError: "Dealt with by A. refused", open: false }).open, false);
  assert.equal(autoSentNote({ status: "SENT", lastError: "Sent without its file: a.pdf", open: true }).open, true);
  assert.equal(autoSentNote({ status: "RETRYING", lastError: "no answer", open: false }), null);
  assert.equal(unreadScanWords("Not finished: closed"), "Not read yet: the upload was closed too early.");
  assert.equal(unreadScanWords("too dark"), "Could not be read (too dark).");
});

test("the figures come from the notes and the tables", async () => {
  const sql = new DatabaseSync(":memory:");
  sql.exec(`CREATE TABLE email_threads (id, status, trashed_at); CREATE TABLE email_messages (id, thread_id);
    CREATE TABLE email_attachments (message_id, storage_path);
    INSERT INTO email_threads VALUES ('t1','open',NULL), ('t2','closed',NULL);
    INSERT INTO email_messages VALUES ('m1','t1'), ('m2','t2');
    INSERT INTO email_attachments VALUES ('m1',''), ('m1','mail/x'), ('m2','');
    CREATE TABLE purchase_invoices (id, org_id, status, is_opening, created_at);
    CREATE TABLE ledger_journal_entries (org_id, source_type, source_id);
    INSERT INTO purchase_invoices VALUES ('in','hookka','CONFIRMED',0,'2026-12-20'), ('out','hookka','CONFIRMED',0,'2026-12-20'),
      ('new','hookka','CONFIRMED',0,'2026-12-26T03:00:00.000Z'), ('draft','hookka','DRAFT',0,'2026-12-20'), ('opening','hookka','CONFIRMED',1,'2026-12-20');
    INSERT INTO ledger_journal_entries VALUES ('hookka','purchase_invoice','in');
    CREATE TABLE inter_company_config (id, auto_create_mirror_docs); INSERT INTO inter_company_config VALUES (1, 0);`);
  const stmt = (q, a = []) => ({ bind: (...v) => stmt(q, v), first: async () => sql.prepare(q).get(...a) ?? null, all: async () => ({ results: sql.prepare(q).all(...a) }), run: async () => sql.prepare(q).run(...a) });
  const kv = kvStore();
  await noteJob(kv, "backup", { parts: 3, bytes: 9 }, ago(2));
  await notePush(kv, 4, 1, ago(0));
  const s = await readJobSignals({ prepare: (q) => stmt(q) }, { SESSION_CACHE: kv, CONNECT_LOGIN_KEY: "k", VAPID_PUBLIC_KEY: "a", VAPID_PRIVATE_KEY: "b", MAIL_INBOUND_SECRET: "m", PUSH_CRON_SECRET: "p" }, new Date(NOW));
  assert.equal(s.mailIn.filesNotSaved, 1);
  assert.equal(s.ledger.missing, 1);
  assert.deepEqual(s.backup.facts, { parts: 3, bytes: 9 });
  assert.deepEqual(s.push.today, { sent: 4, failed: 1 });
  assert.equal(s.sister, "off");
  assert.equal((await readJob(kv, "ledger", ago(0))).at, null);
  assert.equal((await readJobSignals({ prepare: (q) => stmt(q) }, { SESSION_CACHE: kv }, new Date(NOW))).chatNotices, "off");
});

test("a sign-out notice the chat did not accept is kept, and sent again until it is", async (t) => {
  const kv = kvStore();
  const env = { CONNECT_LOGIN_KEY: "k", SESSION_CACHE: kv };
  let up = false;
  const sent = [];
  t.mock.method(globalThis, "fetch", async (_u, init) => {
    sent.push(JSON.parse(init.body).email);
    return new Response("", { status: up ? 200 : 503 });
  });
  const waits = [];
  await tellConnectPasswordChanged({ env, req: { url: "https://erp.zz.test/x" }, executionCtx: { waitUntil: (p) => waits.push(p) } }, "a@zz.test");
  await Promise.all(waits);
  assert.equal((await waitingNotices(kv)).length, 1);
  const later = Date.now() + 5 * 60_000;
  assert.deepEqual(await resendNotices(env, later), { sent: 0, waiting: 1 });
  up = true;
  assert.deepEqual(await resendNotices(env, later), { sent: 1, waiting: 0 });
  assert.deepEqual(await waitingNotices(kv), []);
  assert.deepEqual(sent, Array(3).fill("a@zz.test"));
});

test("an address the chat cannot know is not asked about for ever", async (t) => {
  const kv = kvStore();
  t.mock.method(globalThis, "fetch", async () => new Response("", { status: 400 }));
  const waits = [];
  await tellConnectPasswordChanged({ env: { CONNECT_LOGIN_KEY: "k", SESSION_CACHE: kv }, req: { url: "https://erp.zz.test/x" }, executionCtx: { waitUntil: (p) => waits.push(p) } }, "nobody");
  await Promise.all(waits);
  assert.deepEqual(await waitingNotices(kv), []);
});

function outbox() {
  const sql = new DatabaseSync(":memory:");
  sql.exec(`CREATE TABLE outbox_emails (id TEXT, to_address TEXT, subject TEXT, body_html TEXT, body_text TEXT, status TEXT DEFAULT 'PENDING', attempts INTEGER DEFAULT 0,
    last_attempt_at TEXT, last_error TEXT, sent_at TEXT, created_at TEXT, payload_json TEXT, org_id TEXT, attachments_json TEXT)`);
  const stmt = (q, a = []) => ({
    bind: (...v) => stmt(q, v),
    first: async () => sql.prepare(q).get(...a) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...a) }),
    run: async () => ({ success: true, meta: { changes: Number(sql.prepare(q).run(...a).changes) } }),
  });
  const db = { prepare: (q) => stmt(q), batch: async (l) => Promise.all(l.map((s) => s.run())) };
  return { sql, db, c: { env: {}, var: { DB: db }, get: () => undefined }, row: () => sql.prepare("SELECT * FROM outbox_emails").get() };
}

test("a try without an answer is repeated with the same key, so the customer gets one mail", async (t) => {
  const o = outbox();
  await enqueueEmail(o.c, { to: "a@zz.test", subject: "s", html: "<p>h</p>" });
  const keys = [];
  const answers = [() => { throw new Error("timed out"); }, () => new Response("no", { status: 500 }), () => Response.json({ id: "1" })];
  t.mock.method(globalThis, "fetch", async (_u, init) => {
    keys.push(new Headers(init.headers).get("Idempotency-Key"));
    return answers[keys.length - 1]();
  });
  const env = { RESEND_API_KEY: "k", RESEND_FROM_EMAIL: "ERP <erp@zz.test>" };
  for (let i = 0; i < 3; i++) {
    o.sql.exec("UPDATE outbox_emails SET last_attempt_at = '2026-01-01T00:00:00.000Z'");
    await processOutbox(o.db, env);
  }
  assert.equal(o.row().status, "SENT");
  assert.equal(keys.length, 3);
  assert.ok(keys[0]);
  assert.equal(keys[1], keys[0]);
});

test("Brevo gets the key in the mail, and its answer 'already had this one' counts as sent", async (t) => {
  let body;
  t.mock.method(globalThis, "fetch", async (_u, init) => {
    body = JSON.parse(init.body);
    return Response.json({ code: "duplicate_parameter", message: "x" }, { status: 400 });
  });
  const key = "0f0e0d0c-0b0a-4908-8706-050403020100";
  const r = await sendMail({ BREVO_API_KEY: "k" }, "ERP <erp@zz.test>", { to: "a@zz.test", subject: "s", html: "h", sendKey: key, sendKeyUsed: true });
  assert.equal(r.ok, true);
  const first = await sendMail({ BREVO_API_KEY: "k" }, "ERP <erp@zz.test>", { to: "a@zz.test", subject: "s", html: "h", sendKey: key });
  assert.equal(first.ok, false, "a first try cannot be a repeat: that answer is a refusal");
  assert.equal(body.headers.idempotencyKey, key);
});

test("a mail whose file was too big says so after it was sent", async (t) => {
  const o = outbox();
  t.mock.method(globalThis, "fetch", async () => Response.json({ id: "1" }));
  await enqueueEmail(o.c, { to: "a@zz.test", subject: "s", html: "h", attachments: [{ filename: "big.pdf", contentBase64: "A".repeat(12_000_000) }] });
  await processOutbox(o.db, { RESEND_API_KEY: "k", RESEND_FROM_EMAIL: "ERP <erp@zz.test>" });
  assert.equal(o.row().status, "SENT");
  assert.equal(o.row().last_error, "Sent without its file: big.pdf");
});

test("a failed mail stays yellow whatever its age, until somebody dealt with it", () => {
  const base = { db: { ok: true, latency_ms: 1 }, history: { unsaved: 0, oldestMinutes: 0, givenUp: 0 }, dbSizeBytes: 1, scans: null, goodsLeft: 0, banner: null, endpoints: null, slowTimes: null, problems: [] };
  const mail = (e) => buildHealthReport({ ...base, emails: { waiting: 0, oldestMinutes: 0, failed24h: 0, failedTotal: 4, failedOpen: 0, withoutFile: 0, ...e } }, new Date(NOW).toISOString()).checks.find((c) => c.key === "email");
  assert.equal(mail({ failedOpen: 4 }).status, "warning");
  assert.equal(mail({ withoutFile: 1 }).status, "warning");
  assert.equal(mail({}).status, "ok");
});

test("a scan left behind in a closed window is closed; one in a batch that still moves is not", async () => {
  const sql = new DatabaseSync(":memory:");
  sql.exec("CREATE TABLE scan_queue (id, batch_id, status, created_at, started_at, completed_at, error, attempts)");
  const t = (min) => new Date(Date.now() - min * 60_000).toISOString();
  const add = sql.prepare("INSERT INTO scan_queue VALUES (?,?,?,?,?,?,NULL,0)");
  add.run("left", "b1", "queued", t(90), null, null);
  add.run("slow", "b2", "queued", t(90), null, null);
  add.run("done", "b2", "done", t(90), t(6), t(5));
  add.run("new", "b3", "queued", t(5), null, null);
  const stmt = (q, a = []) => ({ bind: (...v) => stmt(q, v), first: async () => null, all: async () => ({ results: sql.prepare(q).all(...a) }), run: async () => (/scan_queue\s+SET/.test(q) && !/CONCAT/.test(q) ? sql.prepare(q).run(...a) : {}) });
  await sweepStuckScans({ prepare: (q) => stmt(q), batch: async () => [] });
  const row = (id) => sql.prepare("SELECT status, error FROM scan_queue WHERE id = ?").get(id);
  assert.equal(row("left").status, "failed");
  assert.match(row("left").error, /^Not finished: /);
  assert.equal(row("slow").status, "queued");
  assert.equal(row("new").status, "queued");
});

const calm = { p50: 90, p95: 300, waits: null, cacheHitRatio: 0.5, fiveXX: 0, feErrCount: 0 };
const quiet = { requests: 4000, serverErrors: 0, mainFailing: [] };
const tone = (x) => computeHealthStatus({ ...calm, ...x }).tone;

test("several small problems are amber, never red", () => {
  assert.equal(tone({ p95: 1500, fiveXX: 1, feErrCount: 11 }), "amber");
  assert.equal(tone({ feErrCount: 60 }), "amber");
  assert.equal(tone({ p95: 2100, requests: 300 }), "amber");
  assert.equal(tone({ p95: 2100, requests: 500 }), "red");
});

test("server errors are red by their share of the last two hours; not measured keeps the old limit", () => {
  assert.equal(tone({ fiveXX: 15, lately: quiet }), "amber");
  assert.equal(tone({ fiveXX: 15, lately: { ...quiet, serverErrors: 15 } }), "amber");
  assert.equal(tone({ fiveXX: 15, lately: { ...quiet, requests: 2000, serverErrors: 15 } }), "red");
  assert.equal(tone({ fiveXX: 15, lately: null }), "red");
});

test("a main address failing three times in a quarter of an hour is red", () => {
  const fail = (min, path = "/api/worker/clock", method = "POST") => ({ path, method, status: 500, at: ago(min / 60) });
  assert.deepEqual(recentTrouble([fail(1), fail(2), fail(14)], NOW).mainFailing, ["clock-in"]);
  assert.deepEqual(recentTrouble([fail(1), fail(2), fail(16)], NOW).mainFailing, []);
  assert.deepEqual(recentTrouble(Array(3).fill(fail(1, "/api/sales-orders", "GET")), NOW).mainFailing, []);
  assert.deepEqual(recentTrouble(Array(3).fill(fail(1, "/api/production-orders/p1/scan-complete")), NOW).mainFailing, ["scanning"]);
  assert.equal(tone({ lately: { ...quiet, mainFailing: ["clock-in"] } }), "red");
});

test("screen errors are judged by the people who meet them now", () => {
  const s = (screenPeople, lately = quiet) => buildHealthReport({
    db: { ok: true, latency_ms: 1 }, emails: null, history: null, dbSizeBytes: 1, scans: null, goodsLeft: 0, endpoints: null, slowTimes: null, problems: [],
    banner: { live: true, inputs: { ...calm, feErrCount: 40, lately }, status: { tone: "amber", detail: "" }, recent: { requests: 900, p95: 300, lastErrorAt: null, errorHours: 0, fewErrors: 0, screenPeople } },
  }, new Date(NOW).toISOString()).checks.find((c) => c.key === "speed_errors").status;
  assert.equal(s(2), "ok");
  assert.equal(s(4), "warning");
  assert.equal(s(null), "warning", "not measured: the day's count decides");
  assert.equal(s(0, { ...quiet, mainFailing: ["sign-in"] }), "warning");
});

test("a sister order that could not be made is said to the person who saves", () => {
  assert.match(mirrorNotMade("buyer-not-in-sister-customer-catalog"), /did not get its sales order/);
  assert.equal(mirrorNotMade("auto-create-off"), null);
  const po = readFileSync("src/api/routes/purchase-orders.ts", "utf8");
  assert.equal(po.match(/mirrorNotMade\(/g).length, 2);
});

test("the backup is only reported after every part and the list were checked", () => {
  const y = readFileSync(".github/workflows/backup.yml", "utf8");
  const at = (s) => (assert.ok(y.includes(s), s), y.indexOf(s));
  assert.ok(at("MANIFEST_STATUS=$(curl") < at("Verify every uploaded part") && at('"$got" != "$want"') < at("backup-prune'"));
});
