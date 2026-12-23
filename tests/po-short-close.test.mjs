// ---------------------------------------------------------------------------
// po-short-close.test.mjs — HK-0119. The Hookka office bills POs straight
// from the PO without a GRN, so a PO the supplier under-delivered never
// reaches RECEIVED and could only be Cancelled. CONFIRMED / PARTIAL_RECEIVED
// may now go straight to CLOSED; RECEIVED still needs a posted GRN.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { Hono } = await import("hono");
const { default: poApp } = await import(
  pathToFileURL(resolve(process.cwd(), "src/api/routes/purchase-orders.ts")).href
);

function harness(status, { postedGrn = false } = {}) {
  const existing = {
    id: "po-1",
    poNo: "PO-2608-026",
    supplierId: "s-1",
    supplierName: "SOOMAX",
    status,
    subtotalSen: 36000,
    totalSen: 36000,
    orderDate: "2026-08-03",
    expectedDate: "2026-08-10",
    receivedDate: null,
    notes: "",
    purchase_org_code: "HOOKKA",
  };
  const updates = [];
  const stmt = (sql, args = []) => ({
    sql,
    args,
    bind: (...a) => stmt(sql, a),
    async first() {
      if (/FROM purchase_orders WHERE id = \?/.test(sql)) return existing;
      if (postedGrn && /FROM grns/.test(sql) && /status IN \('POSTED','CONFIRMED'\)/.test(sql)) return { id: "grn-1" };
      return null;
    },
    async all() {
      return { results: [] };
    },
    async run() {
      return { success: true, meta: { changes: 1 } };
    },
  });
  const DB = {
    prepare: (sql) => stmt(sql.replace(/\s+/g, " ").trim()),
    async exec() {
      return { count: 0 };
    },
    async batch(stmts) {
      for (const s of stmts) if (/^UPDATE purchase_orders SET/.test(s.sql)) updates.push(s.args);
      return stmts.map(() => ({ success: true, meta: { changes: 1 } }));
    },
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", DB);
    c.set("orgId", "org-1");
    c.set("userId", "u-1");
    c.set("userRole", "SUPER_ADMIN");
    await next();
  });
  app.route("/", poApp);
  const put = (body) =>
    app.request(
      "/po-1",
      { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      { SESSION_CACHE: undefined },
    );
  return { put, updates };
}
// UPDATE bind order: supplierId, supplierName, subtotal, total, status, orderDate, expectedDate, receivedDate, notes, org, updated_at, id
const statusOf = (args) => args[4];
const notesOf = (args) => args[8];

for (const from of ["CONFIRMED", "PARTIAL_RECEIVED"]) {
  test(`${from} -> CLOSED without a GRN is allowed and keeps the reason in notes`, async () => {
    const { put, updates } = harness(from);
    const notes = "[CLOSED 2026-10-28: supplier sent 180 of 400, rest not coming]";
    const res = await put({ status: "CLOSED", notes });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(updates.length, 1);
    assert.equal(statusOf(updates[0]), "CLOSED");
    assert.equal(notesOf(updates[0]), notes);
  });
}

test("CONFIRMED -> RECEIVED still needs a posted GRN", async () => {
  const { put, updates } = harness("CONFIRMED");
  const res = await put({ status: "RECEIVED" });
  assert.equal(res.status, 412);
  assert.equal(updates.length, 0);
});

// BUG-2026-11-28-611: the bare "Mark Partially Received" flipped CONFIRMED POs
// with nothing received. PARTIAL_RECEIVED now takes the same posted-GRN gate.
test("CONFIRMED -> PARTIAL_RECEIVED needs a posted GRN too", async () => {
  const { put, updates } = harness("CONFIRMED");
  const res = await put({ status: "PARTIAL_RECEIVED" });
  assert.equal(res.status, 412);
  const body = await res.json();
  assert.equal(body.requiresGrn, true);
  assert.match(body.error, /Receive the goods first/);
  assert.equal(updates.length, 0);
});

test("CONFIRMED -> PARTIAL_RECEIVED is allowed once a GRN is posted", async () => {
  const { put, updates } = harness("CONFIRMED", { postedGrn: true });
  const res = await put({ status: "PARTIAL_RECEIVED" });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(statusOf(updates[0]), "PARTIAL_RECEIVED");
});

test("the PO detail page and the phone offer Mark Partially Received only with a posted GRN", () => {
  const page = readFileSync(resolve(process.cwd(), "src/pages/procurement/detail.tsx"), "utf8");
  assert.match(
    page,
    /po\.status === "CONFIRMED"\) \{[\s\S]{0,600}?if \(hasPostedGrn\) \{\s*statusActions\.push\(\{ label: "Mark Partially Received"/,
  );
  assert.equal(page.match(/label: "Mark Partially Received"/g)?.length, 1);
});

test("DRAFT and SUBMITTED cannot be closed (nothing was ordered yet)", async () => {
  for (const from of ["DRAFT", "SUBMITTED"]) {
    const { put, updates } = harness(from);
    const res = await put({ status: "CLOSED" });
    assert.equal(res.status, 400, from);
    assert.equal(updates.length, 0);
  }
});

test("detail page offers Close PO on CONFIRMED / PARTIAL_RECEIVED and writes a [CLOSED …] note", () => {
  const page = readFileSync(resolve(process.cwd(), "src/pages/procurement/detail.tsx"), "utf8");
  assert.match(page, /const canCloseShort = \["CONFIRMED", "PARTIAL_RECEIVED"\]\.includes\(po\.status\)/);
  assert.match(page, /const target = closeShort \? "CLOSED" : "CANCELLED"/);
  assert.match(page, /const annotation = `\[\$\{target\} \$\{today\}: \$\{reason\}\]`/);
});

// Cancel on a PO with a posted GRN left the GRN's stock + cost in place and hid
// Create Invoice. The server now refuses it; Close PO is the way to end it.
for (const from of ["CONFIRMED", "PARTIAL_RECEIVED"]) {
  test(`${from} -> CANCELLED is refused once a GRN is posted`, async () => {
    const { put, updates } = harness(from, { postedGrn: true });
    const res = await put({ status: "CANCELLED", notes: "[CANCELLED 2026-11-30: supplier stopped]" });
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /Use Close PO/);
    assert.equal(updates.length, 0);
  });
}

test("PARTIAL_RECEIVED -> CANCELLED without a posted GRN is still allowed", async () => {
  const { put, updates } = harness("PARTIAL_RECEIVED");
  const res = await put({ status: "CANCELLED" });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(statusOf(updates[0]), "CANCELLED");
});
