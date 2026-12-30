// What staff read from the AI connector is in words. Every change that is open
// is proposed with sample values, and its card (or refusal) is checked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fakeDb } from "./_mcp-fake-db.mjs";

const ch = await import("../src/api/lib/mcp-change.ts");
const words = await import("../src/api/lib/mcp-words.ts");

const catalog = JSON.parse(readFileSync("src/api/lib/mcp-write-catalog.json", "utf8"));
const open = (catalog.routes ?? catalog).filter((r) => r.tier !== "never");

const BAD = [
  [/\/api\//, "an address"],
  [/\b(GET|POST|PUT|PATCH|DELETE)\s+\//, "a method and a path"],
  [/\bHTTP \d/, "a status number"],
  [/\bnull\b|\bundefined\b|\[object/, "a program word"],
  [/\b[a-z][a-z-]+:(read|create|update|delete|approve|post|check)\b/, "a permission key"],
  [/\d{4}-\d{2}-\d{2}/, "a date the screens do not write that way"],
];

function check(text, where) {
  for (const [re, what] of BAD) assert.doesNotMatch(text, re, `${where}: ${what}`);
  for (const line of text.split("\n").filter((l) => l.startsWith("- "))) {
    const label = line.slice(2).split(":")[0];
    assert.doesNotMatch(label, /_|\b[a-z]+[A-Z][a-z]+/, `${where}: a field code in "${line}"`);
  }
}

const sample = (key) =>
  /Sen$/.test(key) ? 123450 : /date|At$/i.test(key) ? "2026-12-20" : /Ids$/.test(key) ? ["rec-1"] : /Id$/.test(key) ? "rec-1" : /status/i.test(key) ? "IN_PROGRESS" : /^(is|has)[A-Z]|Enabled$/.test(key) ? true : "sample";

test("every open change reads in words: its card, or why it was not proposed", async () => {
  const record = { id: "rec-1", code: "ZZ-1", name: "ZZ Sample", status: "OPEN", items: [] };
  const deps = { read: async () => ({ status: 200, body: { success: true, data: record } }), can: async () => true, role: "SUPER_ADMIN", db: fakeDb() };
  let cards = 0;
  for (const r of open) {
    const where = `${r.method} ${r.path}`;
    const path = r.path.replace(/:(\w+)(\{[^}]+\})?/g, "rec-1");
    const body = Object.fromEntries((r.bodyKeys ?? []).slice(0, 8).map((k) => [k, sample(k)]));
    let built;
    try {
      built = await ch.buildGenericChange(deps, { method: r.method, path, body });
    } catch {
      continue; // needs a database (mailbox and access checks); covered by their own tests
    }
    if (!built.ok) {
      check(words.plainText(built.error), where);
      continue;
    }
    const unreadable = await ch.readBefore(deps, built.payload);
    if (unreadable) {
      check(words.plainText(unreadable), where);
      continue;
    }
    const card = ch.changeSummary(built.payload, built.warnings);
    check(card, where);
    assert.match(card, /\nCompany: /, where);
    assert.match(card, /\nNothing is saved yet\./, where);
    cards += 1;
  }
  assert.ok(cards > 100, `only ${cards} cards were made`);
});

test("a server code or permission key is a sentence", async () => {
  const { codeSentence } = await import("../src/lib/error-words.ts");
  assert.match(codeSentence("PUNCH_IN_FIRST"), /Clock in first/);
  assert.match(codeSentence("leaves:update"), /permission to change Leaves/);
  assert.match(codeSentence("SOMETHING_NEW"), /tell IT \(code: SOMETHING_NEW\)/);
  assert.equal(codeSentence("Order is locked: production has started."), null);
});

test("what else a change does is said when it happens, and only then", async () => {
  const { alsoHappens, ROUTES_WITH_EFFECTS } = await import("../src/api/lib/mcp-also-happens.ts");
  const known = new Set(open.map((r) => `${r.method} ${r.path}`));
  assert.deepEqual(ROUTES_WITH_EFFECTS.filter((key) => !known.has(key)), [], "a line for a change the connector does not offer");
  const says = (key, sent, before = {}) => {
    const [method, path] = key.split(" ");
    const lines = alsoHappens({ method, path }, sent, before).join(" ");
    check(lines, key);
    return lines;
  };
  const DO = "PUT /api/delivery-orders/:id";
  assert.equal(says(DO, { remarks: "Call first" }, { status: "DRAFT", remarks: "" }), "");
  assert.equal(says(DO, { status: "DRAFT" }, { status: "DRAFT" }), "");
  assert.match(says(DO, { status: "LOADED" }, { status: "DRAFT" }), /leave stock.*customer is emailed/);
  assert.match(says(DO, { status: "DELIVERED" }, { status: "LOADED" }), /draft invoice is made.*customer is emailed the invoice/);
  assert.match(says(DO, { status: "DELIVERED", deliveryIncomplete: true }, { status: "LOADED" }), /No invoice is made/);
  assert.doesNotMatch(says(DO, { status: "DELIVERED" }, { status: "INVOICED" }), /emailed/);
  assert.match(says(DO, { status: "CANCELLED" }, { status: "DELIVERED" }), /back into stock/);
  const SO = "PUT /api/sales-orders/:id";
  assert.equal(says(SO, { reference: "A" }, { status: "CONFIRMED" }), "");
  assert.match(says(SO, { items: [{ id: "1" }] }, { status: "CONFIRMED" }), /made again/);
  assert.equal(says(SO, { items: [{ id: "1" }] }, { status: "DRAFT" }), "");
  assert.match(says(SO, { status: "CANCELLED" }, { status: "CONFIRMED" }), /cancelled too/);
  const WORKER = "PUT /api/workers/:id";
  assert.equal(says(WORKER, { phone: "012" }, { status: "ACTIVE", phone: "011" }), "");
  assert.match(says(WORKER, { basicSalarySen: 200000 }, { status: "ACTIVE", basicSalarySen: 180000 }), /salary in use now is corrected/);
  assert.match(says("POST /api/supplier-payments/:paymentNo/lifecycle", { action: "void" }), /owed again/);
  assert.match(says("POST /api/supplier-payments/:paymentNo/lifecycle", { action: "unvoid" }), /counts again/);
  assert.match(says("POST /api/announcements", { title: "Hi", targetUserIds: ["u1"] }), /^The named people/);
  assert.match(says("POST /api/announcements", { title: "Hi" }), /^Every worker/);
  const WIP = "POST /api/stock-adjustments/wip-bulk";
  assert.match(says(WIP, { lines: [{ direction: "IN", qty: 2 }] }), /^What comes into stock/);
  assert.match(says(WIP, { lines: [{ direction: "OUT", qty: 1, jobCardId: "jc1" }] }), /^The order a piece is taken from has to make that piece again/);
  assert.equal(says(WIP, { lines: [{ direction: "OUT", qty: 1 }] }), "");
  assert.match(says("POST /api/grn", { poId: "po1", arrival_state: "ARRIVED" }), /into stock at once/);
  assert.equal(says("POST /api/grn", { poId: "po1" }), "");
  assert.equal(says("POST /api/grn", { ocrUsed: true }), "");
  assert.match(says("PUT /api/grn/:id", { status: "DRAFT" }, { status: "POSTED" }), /not taken out of stock/);
  assert.match(says("PUT /api/credit-notes/:id", { status: "POSTED" }, { status: "DRAFT" }), /owes that much less/);
  assert.equal(says("PUT /api/credit-notes/:id", { status: "POSTED" }, { status: "APPROVED" }), "");
  assert.equal(says("PUT /api/debit-notes/:id", { status: "APPROVED" }, { status: "DRAFT" }), "");
  assert.match(says("PUT /api/invoices/:id", { status: "CANCELLED" }, { status: "SENT" }), /invoiced again/);
  assert.equal(says("PUT /api/invoices/:id", { notes: "x" }, { status: "SENT" }), "");
  assert.match(says("PUT /api/leaves/:id", { status: "APPROVED" }, { status: "PENDING" }), /told of the decision/);
  assert.equal(says("PUT /api/leaves/:id", { reason: "x" }, { status: "PENDING" }), "");
  assert.match(says("PUT /api/service-orders/:id/status", { status: "CANCELLED" }, { mode: "STOCK_SWAP" }), /back into stock/);
  assert.match(says("PUT /api/service-orders/:id/status", { status: "RESERVED" }, { status: "CANCELLED", mode: "STOCK_SWAP" }), /set aside from stock again/);
  assert.match(says("PUT /api/service-orders/:id/status", { status: "IN_PRODUCTION" }, { status: "CANCELLED", mode: "REPRODUCE" }), /go back to where they were/);
  const QC = "POST /api/qc-pending/:id/complete";
  assert.match(says(QC, { subjectType: "JOB_CARD", items: [{ result: "FAIL" }] }), /done again/);
  assert.equal(says(QC, { subjectType: "JOB_CARD", items: [{ result: "PASS" }] }), "");
  for (const key of ROUTES_WITH_EFFECTS) says(key, {}, null);
});

const reader = (read) => ({ read, can: async () => true, role: "SUPER_ADMIN", db: fakeDb() });

test("the card is worked out from the record as it is now: a draft that is loaded leaves stock", async () => {
  const record = { id: "do-1", doNo: "DO-1", customerName: "Tan Furniture", status: "DRAFT", remarks: "", items: [] };
  const at = reader(async () => ({ status: 200, body: { data: record } }));
  const propose = async (body) => {
    const built = await ch.buildGenericChange(at, { method: "PUT", path: "/api/delivery-orders/do-1", body });
    assert.ok(built.ok, built.error);
    assert.equal(await ch.readBefore(at, built.payload), null);
    return ch.changeSummary(built.payload, built.warnings);
  };
  assert.match(await propose({ status: "LOADED" }), /Also: The goods leave stock and their racks are emptied\./);
  assert.doesNotMatch(await propose({ remarks: "Call first" }), /leave stock/);
});

test("a record that cannot be read: the refusal says why and what to do", async () => {
  const said = async (status) => {
    const built = await ch.buildGenericChange(reader(async () => ({ status: 200, body: { data: { id: "so-1" } } })), { method: "PUT", path: "/api/sales-orders/3f0c1d2e-1111-4222-8333-444455556666", body: { reference: "A" } });
    assert.ok(built.ok, built.error);
    return ch.readBefore(reader(async () => ({ status, body: {} })), built.payload);
  };
  assert.equal(await said(404), "This sales order was not found, or you may not open it. Check the number and ask the AI again.");
  assert.match(await said(403), /^Your access does not cover this sales order.*Ask a Super Admin/);
  assert.match(await said(500), /^Hookka could not open this sales order just now\. Nothing was changed\./);
});

// Every value a hand-written title switches on.
const SENT = [
  {},
  ...["void", "unvoid", "delete", "prepare", "check", "approve", "reject", "withdraw", "mark-submitted", "record-result", "cancel", "reconcile", "add-transaction", "PACK", "LOAD", "DELIVER", "RETURN"].map((action) => ({ action })),
  ...["APPROVED", "REJECTED", "PAID", "DRAFT", "POSTED", "CONFIRMED", "CANCELLED", "SENT", "closed", "open"].map((status) => ({ status })),
  ...["reopen", "ignored", "strict", "paid", "cleared", "dispose", "restore", "isOpening", "sent", "trashed", "isActive", "apply", "confirm", "dryRun", "autoScheduleEnabled", "logMaintenance", "interCompanyConfig", "assignedToUserId"].flatMap((k) => [{ [k]: true }, { [k]: false }]),
  ...["completedDate", "distributedAt", "dueDate", "rackingNumber", "pic1Id"].flatMap((k) => [{ jobCardId: "jc1", [k]: "2026-12-20" }, { jobCardId: "jc1", [k]: null }]),
  { returnType: "PURE_RETURN" },
  { returnType: "REPAIR_REDELIVER" },
  { kind: "EXCHANGE" },
  ...["REPRODUCE", "STOCK_SWAP", "REPAIR"].map((mode) => ({ mode })),
];

const CODE_WORDS = [
  [/\//, "a slash"],
  [/_/, "an underscore"],
  [/\b[a-z]+[A-Z]/, "a camelCase word"],
  [/lifecycle|backfill|resync|seed|payload|config\b|\bGL\b/i, "a code word"],
  [/\.$/, "a full stop (the card adds it)"],
  [/ {2}|^ | $|[[\]{}]/, "a gap or a leftover mark"],
];

test("every open change has a hand-written first line that reads well", async () => {
  const { ACTION_TITLES, actionTitle } = await import("../src/api/lib/mcp-action-titles.ts");
  const keys = open.map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(
    keys.filter((k) => !ACTION_TITLES[k]),
    [],
    "add a plain-English first line for these to ACTION_TITLES in src/api/lib/mcp-action-titles.ts",
  );
  assert.deepEqual(Object.keys(ACTION_TITLES).filter((k) => !keys.includes(k)), [], "a title for a change the connector does not offer");
  for (const r of open) {
    const paths = r.path.includes(":act{") ? ["cancel", "start", "end"].map((a) => `/api/meetings/meetings/m1/${a}`) : [r.path];
    for (const sent of SENT) {
      for (const path of paths) {
        for (const who of ["ZZ-1", ""]) {
          const title = actionTitle(r.method, r.path, who, sent, null, path);
          const where = `${r.method} ${r.path} ${JSON.stringify(sent)}: "${title}"`;
          for (const [re, what] of CODE_WORDS) assert.doesNotMatch(title, re, `${where} has ${what}`);
          assert.match(title, /^[A-Z]/, where);
          assert.ok(title.replace(who, "").length <= 70, `${where} is too long`);
          assert.doesNotMatch(title, /\b(for|of|from|as|by|with|the|a|an|at)$/i, `${where} stops half way`);
        }
      }
    }
  }
});

test("one address that does different things says which", async () => {
  const { actionTitle } = await import("../src/api/lib/mcp-action-titles.ts");
  const say = (key, sent, path = "") => actionTitle(...key.split(" "), "X-1", sent, null, path || key.split(" ")[1]);
  const OR = "POST /api/accounting/official-receipts/:id/lifecycle";
  assert.equal(say(OR, { action: "void" }), "Void official receipt X-1");
  assert.equal(say(OR, { action: "unvoid" }), "Bring back voided official receipt X-1");
  const PV = "POST /api/accounting/payment-vouchers/:id/approval";
  assert.equal(say(PV, { action: "approve" }), "Approve payment voucher X-1");
  assert.equal(say(PV, { action: "reject" }), "Reject payment voucher X-1");
  const MEET = "POST /api/meetings/meetings/:id/:act{cancel|start|end}";
  assert.equal(say(MEET, {}, "/api/meetings/meetings/m1/cancel"), "Cancel meeting X-1");
  assert.equal(say(MEET, {}, "/api/meetings/meetings/m1/end"), "End meeting X-1");
  const PO = "PATCH /api/production-orders/:id";
  assert.equal(say(PO, { jobCardId: "j", completedDate: "2026-12-20" }), "Complete job card X-1");
  assert.equal(say(PO, { jobCardId: "j", completedDate: null }), "Undo the completion of job card X-1");
  assert.match(say("POST /api/admin/health/db-size-code-backfill", {}), /nothing changes/);
  assert.doesNotMatch(say("POST /api/admin/health/db-size-code-backfill", { apply: true }), /nothing changes/);
});

test("the card starts with the hand-written line", async () => {
  const record = { id: "do-1", doNo: "DO-1", status: "DRAFT", remarks: "", items: [] };
  const at = reader(async () => ({ status: 200, body: { data: record } }));
  const built = await ch.buildGenericChange(at, { method: "PUT", path: "/api/delivery-orders/do-1", body: { remarks: "Call first" } });
  assert.ok(built.ok, built.error);
  assert.equal(await ch.readBefore(at, built.payload), null);
  assert.match(ch.changeSummary(built.payload, built.warnings), /^Change DO DO-1\.\n/);
});
