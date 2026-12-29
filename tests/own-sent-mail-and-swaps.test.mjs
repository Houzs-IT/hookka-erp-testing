// A person sees their own records: the auto-sent mail log, finished pieces and
// swaps, and the overdue report.
import assert from "node:assert/strict";
import { Hono } from "hono";
import mailCenter from "../src/api/routes/mail-center.ts";
import reports, { briefFor } from "../src/api/routes/reports.ts";
import { enqueueEmail } from "../src/api/lib/email-outbox.ts";
import { appFor, arms, ok, order, patch, rid, t } from "./_work-order-db.mjs";

function mount(db, path, routes, userId, role) {
  const app = new Hono();
  app.onError((e, c) => c.json({ error: String(e?.stack ?? e) }, 500));
  app.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("orgId", "hookka");
    c.set("userId", userId);
    c.set("userRole", role);
    await next();
  });
  app.route(path, routes);
  return async (url) => {
    const res = await app.request(url, {}, {}, { waitUntil(p) { p?.catch?.(() => {}); }, passThroughOnException() {} });
    const type = res.headers.get("content-type") ?? "";
    return { status: res.status, body: type.includes("json") ? await res.json() : await res.text() };
  };
}

// ---- the auto-sent mail log -------------------------------------------------
const PDF = JSON.stringify([{ filename: "a.pdf", contentBase64: "JVBERi0=" }]);
function mailTables(db) {
  db.raw.exec(`
    CREATE TABLE mail_user_scope (org_id TEXT, user_id TEXT, level TEXT);
    CREATE TABLE email_addresses (id TEXT, org_id TEXT, address TEXT, active INTEGER, assigned_user_id TEXT, assigned_dept TEXT);
    CREATE TABLE email_address_access (org_id TEXT, address_id TEXT, user_id TEXT);
    CREATE TABLE outbox_emails (id TEXT, to_address TEXT, subject TEXT, body_html TEXT, body_text TEXT, payload_json TEXT,
      attachments_json TEXT, org_id TEXT, status TEXT DEFAULT 'SENT', attempts INTEGER, last_error TEXT,
      last_attempt_at TEXT, sent_at TEXT, created_at TEXT);
    INSERT INTO mail_user_scope VALUES ('hookka', 'boss', 'company');
    INSERT INTO email_addresses VALUES ('m1', 'hookka', 'me_1@example.test', 1, 'me', NULL);
  `);
  const add = db.raw.prepare(
    "INSERT INTO outbox_emails (id, to_address, subject, body_text, payload_json, attachments_json, org_id, created_at) VALUES (?, ?, 's', 'b', ?, ?, 'hookka', ?)",
  );
  add.run("mine-sent", "a@example.test", '{"sentByUserId":"me"}', PDF, "4");
  add.run("to-me", "b@example.test, Me_1@example.test", null, PDF, "3");
  add.run("theirs", "c@example.test", '{"sentByUserId":"other"}', PDF, "2");
  add.run("system", "mex1@example.test", null, PDF, "1");
  add.run("queued", "d@example.test", '{"kind":"mail-center-send","sentByUserId":"me"}', PDF, "0");
}
const ids = (r) => (assert.ok(r.body.rows, JSON.stringify(r.body).slice(0, 800)), r.body.rows.map((x) => x.id));

t("the auto-sent log shows a reader what they sent and what went to their mailboxes", async (db) => {
  mailTables(db);
  const me = mount(db, "/mail", mailCenter, "me", "SALES");
  const list = await me("/mail/outbox");
  assert.deepEqual(ids(list), ["mine-sent", "to-me"]);
  assert.equal(list.body.counts.sent, 2);
  for (const id of ["mine-sent", "to-me"]) {
    assert.equal((await me(`/mail/outbox/${id}`)).status, 200, id);
    assert.equal((await me(`/mail/outbox/${id}/attachments/0/download`)).status, 200, id);
  }
  for (const id of ["theirs", "system", "queued"]) {
    assert.equal((await me(`/mail/outbox/${id}`)).status, 404, id);
    assert.equal((await me(`/mail/outbox/${id}/attachments/0/download`)).status, 404, id);
  }
});

t("a mail admin keeps the whole auto-sent log", async (db) => {
  mailTables(db);
  const boss = mount(db, "/mail", mailCenter, "boss", "OFFICE");
  assert.deepEqual(ids(await boss("/mail/outbox")), ["mine-sent", "to-me", "theirs", "system"]);
  assert.equal((await boss("/mail/outbox/system/attachments/0/download")).status, 200);
});

t("a queued email remembers who caused it, and one the system sends has no sender", async (db) => {
  db.raw.exec("CREATE TABLE outbox_emails (id TEXT, to_address TEXT, subject TEXT, body_html TEXT, body_text TEXT, payload_json TEXT, attachments_json TEXT, org_id TEXT, status TEXT, attempts INTEGER, last_attempt_at TEXT, last_error TEXT)");
  const send = async (userId) => {
    const c = { get: (k) => (k === "userId" ? userId : "hookka"), var: { DB: db }, env: {} };
    const { id } = await enqueueEmail(c, { to: "a@example.test", subject: "s", html: "h", firstAttemptError: "x" });
    return db.raw.prepare("SELECT payload_json AS p FROM outbox_emails WHERE id = ?").get(id).p;
  };
  assert.equal(await send("me"), '{"sentByUserId":"me"}');
  assert.equal(await send(undefined), null);
});

// ---- finished pieces, swaps and the overdue report ---------------------------
const ARM = { code: "5531-1A(LHF)", size: "28" };
/** Three orders: mine, another salesperson's, and one nobody is assigned to. */
async function threeOrders(db, call) {
  db.raw.exec(`ALTER TABLE customers ADD COLUMN salesperson_user_id TEXT;
    ALTER TABLE consignment_orders ADD COLUMN customer_id TEXT;
    ALTER TABLE production_orders ADD COLUMN service_order_id TEXT;
    CREATE TABLE IF NOT EXISTS service_orders (id TEXT, customer_id TEXT);
    ALTER TABLE delivery_order_items ADD COLUMN sales_order_no TEXT;
    INSERT INTO customers (id, name, salesperson_user_id) VALUES ('c-mine', 'M', 'me'), ('c-other', 'O', 'other'), ('c-free', 'F', NULL);`);
  const po = {};
  for (const [id, customer] of [["mine", "c-mine"], ["other", "c-other"], ["free", "c-free"]]) {
    [po[id]] = await order(db, id, "2027-06-01", [ARM]);
    db.raw.prepare("UPDATE sales_orders SET customer_id = ?, customer_delivery_date = '2027-06-01', total_sen = 100, status = 'CONFIRMED' WHERE id = ?").run(customer, id);
  }
  const card = (id, dept) => arms(db, po[id], dept).id;
  for (const id of ["other", "free"]) {
    for (const d of ["WOOD_CUT", "FRAMING"]) ok(await patch(call, db, arms(db, po[id], d).id, "COMPLETED"));
  }
  return card;
}
const custOf = (rows) => rows.map((r) => r.orderNo).sort();
const listed = (r) => (assert.ok(r.body.data, JSON.stringify(r.body).slice(0, 900)), r.body.data);

t("a salesperson does not list, take or give pieces of another salesperson's order", async (db, call) => {
  const card = await threeOrders(db, call);
  const sales = appFor(db, { role: "SALES" });
  // The test app signs everyone in as u1.
  db.raw.exec("UPDATE customers SET salesperson_user_id = 'u1' WHERE id = 'c-mine'");

  assert.deepEqual(custOf(listed(await sales("GET", "/api/order-pieces/finished"))), ["SO-free"]);
  assert.deepEqual(custOf((await call("GET", "/api/order-pieces/finished")).body.data), ["SO-free", "SO-other"]);

  const mine = card("mine", "FRAMING");
  const donors = async (who) => custOf(ok(await who("POST", "/api/order-pieces/candidates", { toJobCardIds: [mine] }))[0].from);
  assert.deepEqual(await donors(sales), ["SO-free"]);
  assert.deepEqual(await donors(call), ["SO-free", "SO-other"]);
  assert.equal((await sales("POST", "/api/order-pieces/candidates", { toJobCardIds: [card("other", "WEBBING")] })).status, 404);

  const swap = (who, to, from) => who("POST", "/api/order-pieces/swap", { requestId: rid(), pairs: [{ toJobCardId: to, fromJobCardId: from }] });
  assert.equal((await swap(sales, mine, card("other", "FRAMING"))).status, 404);
  assert.equal((await swap(sales, card("other", "WEBBING"), card("free", "FRAMING"))).status, 404);
  assert.equal(arms(db, "" + db.raw.prepare("SELECT production_order_id AS p FROM job_cards WHERE id = ?").get(mine).p, "FRAMING").status, "WAITING");
  ok(await swap(sales, mine, card("free", "FRAMING")));
});

t("the overdue report keeps to the reader's own customers, and values to those who see them", async (db, call) => {
  await threeOrders(db, call);
  db.raw.exec("UPDATE customers SET salesperson_user_id = 'u1' WHERE id = 'c-mine'");
  db.raw.exec("UPDATE sales_orders SET customer_delivery_date = '2026-01-01'");
  const read = async (userId, role) => {
    const get = mount(db, "/r", reports, userId, role);
    const res = await get("/r/overdue.json");
    assert.ok(res.body.data, JSON.stringify(res.body).slice(0, 900));
    return { json: res.body.data, html: (await get("/r/overdue")).body };
  };
  const sales = await read("u1", "SALES");
  assert.deepEqual(sales.json.rows.map((r) => r.salesOrderId).sort(), ["free", "mine"]);
  assert.deepEqual([sales.json.totals.salesOrders, sales.json.totals.totalSen], [2, 200]);
  assert.match(sales.html, /Total Value/);
  const rnd = await read("u2", "R_AND_D");
  assert.equal(rnd.json.rows.length, 3);
  assert.ok(!("totalSen" in rnd.json.totals) && rnd.json.rows.every((r) => !("totalSen" in r)));
  assert.doesNotMatch(rnd.html, /Total Value|>Value</);
  const office = await read("u3", "SUPER_ADMIN");
  assert.deepEqual([office.json.rows.length, office.json.totals.totalSen], [3, 300]);
});

t("the morning brief's overdue part keeps to the reader's own customers", async (db, call) => {
  await threeOrders(db, call);
  const row = (id, daysOverdue) => ({ salesOrderId: id, totalQty: 1, totalSen: 100, daysOverdue });
  const brief = (rows) => ({
    aiFocus: "Most overdue first.", schedule: { totals: { jobCards: 7 } },
    overdue: { date: "2026-12-29", totals: { salesOrders: rows.length, units: rows.length, totalSen: 1, worstDays: 9 }, rows },
  });
  const read = (userId, role, rows) =>
    briefFor({ get: (k) => ({ userId, userRole: role, orgId: "hookka" })[k], var: { DB: db }, env: {} }, brief(rows));
  const all = [row("other", 9), row("mine", 5), row("free", 2)];
  const sales = await read("me", "SALES", all);
  assert.deepEqual(sales.overdue.rows.map((r) => r.salesOrderId), ["mine", "free"]);
  assert.deepEqual([sales.overdue.totals.salesOrders, sales.overdue.totals.worstDays, sales.aiFocus], [2, 5, null]);
  assert.equal(sales.schedule.totals.jobCards, 7);
  assert.equal((await read("me", "SALES", all.slice(1))).aiFocus, "Most overdue first.");
  const boss = await read("u3", "SUPER_ADMIN", all);
  assert.deepEqual([boss.overdue.rows.length, boss.aiFocus], [3, "Most overdue first."]);
});
