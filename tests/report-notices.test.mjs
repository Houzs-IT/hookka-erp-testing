// Automatic reports and reminders are notices in the app, not email.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dispatchReport } from "../src/api/routes/reports.ts";
import { chaseOverdueAcknowledgements } from "../src/api/lib/mail-acks.ts";
import { noticeTarget, toMobilePath } from "../src/pages/m/lib/notification-links.ts";

function fakeDb({ users = [], acks = [] } = {}) {
  const notices = [];
  const updates = [];
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => null,
    all: async () => {
      if (/FROM users WHERE isActive = 1/.test(sql)) return { results: users.filter((u) => args.includes(u.id)) };
      if (/UNION SELECT u\.id/.test(sql)) {
        const rows = users.flatMap((u) => [u.email, ...(u.mailboxes ?? [])].map((address) => ({ ...u, address })));
        return { results: rows.filter((r) => args.includes(r.address)) };
      }
      if (/FROM mail_acknowledgements/.test(sql)) return { results: acks };
      return { results: [] };
    },
    run: async () => {
      if (/INSERT INTO notifications/.test(sql)) notices.push({ title: args[2], link: args[4], userId: args[7] });
      if (/UPDATE mail_acknowledgements/.test(sql)) updates.push(args);
      return { meta: { changes: 1 } };
    },
  });
  return { db: { prepare: (sql) => stmt(sql), batch: async () => [] }, notices, updates };
}

test("a report becomes a notice for each listed account; an address with no account is reported", async () => {
  const f = fakeDb({ users: [{ id: "u1", email: "a@x.com", orgId: "hookka" }] });
  const c = { env: {}, var: { DB: f.db }, req: { json: async () => ({ to: ["a@x.com", "nobody@x.com"], date: "2026-09-29" }) } };
  const res = await dispatchReport(c, "overdue");
  assert.deepEqual([res.sent, res.failed], [1, 1]);
  assert.match(res.errors[0], /nobody@x\.com: no active account/);
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0].userId, "u1");
  assert.equal(f.notices[0].link, "/reports/daily?kind=overdue&date=2026-09-29");
});

test("a company mailbox on the list reaches its person, once", async () => {
  const f = fakeDb({ users: [{ id: "u1", email: "a@x.com", orgId: "hookka", mailboxes: ["a@company.com"] }] });
  const c = { env: {}, var: { DB: f.db }, req: { json: async () => ({ to: ["a@x.com", "A@company.com"], date: "2026-09-29" }) } };
  const res = await dispatchReport(c, "overdue");
  assert.deepEqual([res.ok, res.sent, res.failed], [true, 1, 0]);
  assert.equal(f.notices.length, 1);
});

test("an overdue acknowledgement raises a notice and is marked reminded", async () => {
  const f = fakeDb({
    users: [{ id: "u2", email: "b@x.com", orgId: "hookka" }],
    acks: [{ id: "k1", messageId: "m1", address: "b@x.com", userId: "u2", dueAt: "2026-09-01T00:00:00.000Z", subject: "Price list", threadId: "t1" }],
  });
  const res = await chaseOverdueAcknowledgements({ env: {}, var: { DB: f.db } });
  assert.equal(res.chased, 1);
  assert.equal(f.notices[0].link, "/mail-center/t1");
  assert.equal(f.updates.length, 1);
});

test("a phone can open a report notice", () => {
  const link = "/reports/daily?kind=overdue&date=2026-09-29";
  assert.equal(noticeTarget(link), link);
  assert.equal(toMobilePath(link), null, "no phone screen of its own: the page shows in the phone frame");
});

test("reports and the acknowledgement reminder send no email", () => {
  for (const file of ["src/api/routes/reports.ts", "src/api/lib/mail-acks.ts"]) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /sendMail|enqueueEmail/, file);
  }
});
