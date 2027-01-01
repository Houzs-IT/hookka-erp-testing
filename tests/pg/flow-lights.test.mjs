// The lights for work nobody watches, read on real Postgres: every figure could be read,
// and each counts the one record with something missing. Made-up records.
import test from "node:test";
import assert from "node:assert/strict";
import { mapKv } from "../_map-kv.mjs";
import { wholeApp } from "./_app.mjs";
import { pgTestUrl } from "./_url.mjs";

const { db, call } = wholeApp();
const { getSql } = await import("../../src/api/lib/db-pg.ts");
const { SupabaseAdapter } = await import("../../src/api/lib/supabase-compat.ts");
const { readJobSignals } = await import("../../src/api/lib/health-jobs.ts");
const { collectSignals } = await import("../../src/api/lib/health-hub.ts");
const { findMirrorsMissing } = await import("../../src/api/lib/intercompany-mirror-create.ts");
const { ensureMailSchema, ingestInboundEmail } = await import("../../src/api/routes/mail-center.ts");
const { sweepStuckScans } = await import("../../src/api/routes/scan-queue.ts");
const d1 = new SupabaseAdapter(getSql(pgTestUrl(db.database)));
const run = (sql, ...a) => db.raw.prepare(sql).run(...a);
const kv = { ...mapKv(), list: async () => ({ keys: [] }) };
const ago = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString();

test("every figure is read, and counts what is missing", async () => {
  await ensureMailSchema(d1);
  const mail = { from: "buyer@zz.test", deliveredTo: "box@zz.test", subject: "Order", text: "x", missingFiles: [{ filename: "plan.pdf", sizeBytes: 9_000_000 }] };
  assert.equal((await ingestInboundEmail(d1, mail)).ok, true);
  assert.equal((await ingestInboundEmail(d1, mail)).deduped, true);
  run("INSERT INTO suppliers (id, code, name, is_group_company, group_org_code) VALUES ('s1', 'S1', 'Sister', 1, 'OHANA')");
  run("INSERT INTO purchase_orders (id, po_no, supplier_id, status, purchase_org_code, created_at) VALUES ('po1', 'PO-1', 's1', 'CONFIRMED', 'HOOKKA', ?)", ago(5));
  // Claimed, but the sales order was never written: still missing.
  run("INSERT INTO purchase_orders (id, po_no, supplier_id, status, purchase_org_code, created_at) VALUES ('po2', 'PO-2', 's1', 'CONFIRMED', 'HOOKKA', ?)", ago(5));
  run("UPDATE inter_company_config SET auto_create_mirror_docs = 1");
  run("INSERT INTO inter_company_config (id, auto_create_mirror_docs) VALUES (1, 1) ON CONFLICT DO NOTHING");
  const month = ago(24 * 30), now = ago(0);
  assert.equal(await findMirrorsMissing(d1, month, now), "unused", "the switch is on and nothing was ever copied");
  const claim = "INSERT INTO intercompany_mirror_log (id, source_type, source_id, mirror_type, mirror_id, sister_org_code, buyer_org_code, created_at) VALUES (?, 'PO', ?, 'SO', 'so-none', 'OHANA', 'HOOKKA', ?)";
  run(claim, "l2", "po2", ago(2));
  assert.equal(await findMirrorsMissing(d1, month, now), 0, "orders from before the first copy are not counted");
  run(claim, "l0", "po-older", ago(20));
  run("INSERT INTO purchase_invoices (id, pi_no, supplier_id, status, org_id, created_at) VALUES ('pi1', 'PI-1', 's1', 'CONFIRMED', 'hookka', ?)", ago(50));

  const s = await readJobSignals(d1, { SESSION_CACHE: kv, CONNECT_LOGIN_KEY: "k", VAPID_PUBLIC_KEY: "a", VAPID_PRIVATE_KEY: "b", MAIL_INBOUND_SECRET: "m", PUSH_CRON_SECRET: "p" }, new Date());
  assert.equal(s.mailIn?.filesNotSaved, 1);
  assert.equal(s.ledger?.missing, 1);
  assert.deepEqual(s.sister, { missing: 2 });
  assert.deepEqual(s.chatNotices, { waiting: 0, oldestMinutes: 0 });
});

test("failed mail and waiting scans are counted whatever their age; a scan left behind is closed", async () => {
  const mail = "INSERT INTO outbox_emails (id, to_address, subject, body_html, status, attempts, last_attempt_at, last_error, payload_json) VALUES (?, 'a@zz.test', 's', 'h', ?, 3, ?, ?, ?)";
  run(mail, "old", "FAILED", ago(900), "refused", null);
  run(mail, "closed", "FAILED", ago(900), "Dealt with by A. refused", null);
  run(mail, "reply", "FAILED", ago(900), "refused", '{"kind":"mail-center-send"}');
  run(mail, "nofile", "SENT", ago(1), "Sent without its file: a.pdf", null);
  run(mail, "oldreply", "SENT", ago(900), "Sent without its file: a.pdf", '{"kind":"mail-center-send"}');
  await sweepStuckScans(d1); // makes the table
  const scan = "INSERT INTO scan_queue (id, batch_id, file_name, file_size, mime_type, status, created_at) VALUES (?, ?, 'a.pdf', 1, 'application/pdf', 'queued', ?)";
  run(scan, "left", "b1", ago(30));
  run(scan, "new", "b2", ago(0.1));
  await sweepStuckScans(d1);
  const none = async () => null;
  const s = await collectSignals({ db: d1, measureBanner: none, measureEndpoints: none, measureSlowTimes: none, measureErrorPlaces: none });
  assert.deepEqual([s.emails.failedTotal, s.emails.failedOpen, s.emails.withoutFile], [3, 1, 1]);
  assert.deepEqual([s.scans.waiting, s.scans.failed24h], [1, 0]);
  run("UPDATE outbox_emails SET org_id = 'hookka'");
  run("INSERT INTO mail_user_scope (org_id, user_id, level) VALUES ('hookka', 'u1', 'company')");
  const list = await call("GET", "/api/mail-center/outbox?status=OPEN");
  assert.deepEqual([list.status, list.errors], [200, []]);
  assert.deepEqual([list.body.rows.map((r) => r.id).sort(), list.body.counts], [["nofile", "old"], { sent: 1, failed: 2, pending: 0, open: 2 }]);
});
