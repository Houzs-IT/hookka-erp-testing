// The daily check on stored material: what was drawn for production today.
// It never made one task from 8 August to 27 December, because the question named
// a column raw_materials does not have (the name is in `description`) and the
// error was only logged (docs/bugs). Made-up materials.
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { needsSqlite, sqliteD1 } from "./_sqlite-d1.mjs";
import qcPending from "../src/api/routes/qc-pending.ts";

const DAY = "2026-08-09"; // a Sunday: material drawn on it is checked like any other day
const SLOT_12 = `${DAY}T04:00:00.000Z`;
const SLOT_16 = `${DAY}T08:00:00.000Z`;
const SECRET = "test-secret-at-least-16";

const DDL = `
  CREATE TABLE qc_templates (id TEXT PRIMARY KEY, name TEXT, deptCode TEXT, deptName TEXT, itemCategory TEXT, stage TEXT, active INTEGER, notes TEXT, material_family TEXT, rm_check_kind TEXT);
  CREATE TABLE qc_template_items (id TEXT PRIMARY KEY, templateId TEXT, sequence INTEGER, itemName TEXT, criteria TEXT, severity TEXT, isMandatory INTEGER);
  CREATE TABLE qc_inspections (id TEXT PRIMARY KEY, inspectionNo TEXT, templateId TEXT, templateSnapshot TEXT, stage TEXT, itemCategory TEXT, department TEXT, triggerType TEXT, scheduledSlotAt TEXT, status TEXT, result TEXT, notes TEXT, inspectorId TEXT, inspectorName TEXT, inspectionDate TEXT, skipReason TEXT, completedAt TEXT, created_at TEXT, subjectType TEXT, subjectId TEXT, subjectLabel TEXT, source_grn_id TEXT, source_grn_no TEXT, material_family TEXT, source_fg_unit_id TEXT, so_spec TEXT, source_grn_ids TEXT, source_grn_nos TEXT, source_receipt_date TEXT, source_supplier_id TEXT, rm_check_kind TEXT, source_rm_batch_id TEXT, source_batch_age_days INTEGER, sample_reason TEXT);
  CREATE TABLE qc_inspection_items (id TEXT PRIMARY KEY, inspectionId TEXT, sequence INTEGER, itemName TEXT, criteria TEXT, severity TEXT, isMandatory INTEGER, result TEXT, notes TEXT, photoUrl TEXT);
  CREATE TABLE raw_materials (id TEXT PRIMARY KEY, itemCode TEXT, description TEXT, itemGroup TEXT);
  CREATE TABLE rm_batches (id TEXT PRIMARY KEY, rmId TEXT, source TEXT, sourceRefId TEXT, receivedDate TEXT, originalQty REAL, remainingQty REAL);
  CREATE TABLE cost_ledger (id TEXT PRIMARY KEY, date TEXT, type TEXT, batchId TEXT, qty REAL);
  CREATE TABLE grns (id TEXT PRIMARY KEY, grnNumber TEXT, supplierId TEXT, supplierName TEXT, receiveDate TEXT, status TEXT);
  CREATE TABLE grn_items (grnId TEXT, materialCode TEXT, materialName TEXT);
  CREATE TABLE qc_tags (id TEXT PRIMARY KEY, subjectType TEXT, subjectId TEXT, subjectCode TEXT, subjectLabel TEXT, inspectionId TEXT, reason TEXT, severity TEXT, status TEXT, taggedBy TEXT, taggedByName TEXT, taggedAt TEXT);
  CREATE TABLE qc_defects (id TEXT PRIMARY KEY, qcInspectionId TEXT, type TEXT, severity TEXT, description TEXT, actionTaken TEXT);
  CREATE TABLE users (id TEXT PRIMARY KEY, displayName TEXT, email TEXT);
  CREATE TABLE job_cards (id TEXT PRIMARY KEY, completed_at TEXT);
`;

const tpl = (id, family) => ({ id, name: id, deptCode: "WAREHOUSING", deptName: "Warehousing", itemCategory: "GENERAL", stage: "RM", active: 1, material_family: family, rm_check_kind: "STORED" });
const TEMPLATES = [tpl("qct-st-fabric", "FABRIC"), tpl("qct-st-plywood", "PLYWOOD"), tpl("qct-st-general", "GENERAL"), tpl("qct-st-warehouse", null)];
const batch = (id, rmId, receivedDate, source = "OPENING", sourceRefId = null) => ({ id, rmId, source, sourceRefId, receivedDate, originalQty: 10, remainingQty: 8 });
const issue = (id, batchId) => ({ id, date: SLOT_12, type: "RM_ISSUE", batchId, qty: 1 });

function world() {
  const lite = sqliteD1(DDL, {
    qc_templates: TEMPLATES,
    qc_template_items: TEMPLATES.map((t) => ({ id: `${t.id}-1`, templateId: t.id, sequence: 1, itemName: "No damp", criteria: "", severity: "MAJOR", isMandatory: 1 })),
    raw_materials: [
      { id: "rm-f", itemCode: "FAB-1", description: "Test fabric", itemGroup: "S.M-FABR" },
      { id: "rm-p", itemCode: "PLY-1", description: "Test plywood", itemGroup: "PLYWOOD" },
    ],
    grns: [{ id: "g1", grnNumber: "GRN-TEST-001", supplierId: "s1", supplierName: "Supplier One", receiveDate: "2026-05-01", status: "POSTED" }],
    rm_batches: [
      batch("b-old", "rm-f", "2026-05-01", "GRN", "g1"),
      batch("b-mid", "rm-f", "2026-06-01"),
      batch("b-new", "rm-f", "2026-08-01"),
      batch("b-ply", "rm-p", "2026-07-10"),
    ],
    cost_ledger: [issue("l1", "b-new"), issue("l2", "b-old"), issue("l3", "b-mid"), issue("l4", "b-ply"), issue("l5", "b-ply")],
  });
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", lite.DB);
    c.set("userRole", "SUPER_ADMIN");
    await next();
  });
  app.route("/api/qc-pending", qcPending);
  const send = async (path, body, method = "POST") => {
    const sent = body ? JSON.stringify(body) : undefined;
    const res = await app.request(`/api/qc-pending${path}`, {
      method,
      body: sent,
      headers: { "Content-Type": "application/json", "x-cron-secret": SECRET, ...(sent ? { "content-length": String(sent.length) } : {}) },
    }, { CRON_SECRET: SECRET });
    return { status: res.status, body: await res.json() };
  };
  return { lite, send };
}

test("the trigger makes the two oldest batches of each family and one store check, once a day", needsSqlite, async () => {
  const { send } = world();
  const first = (await send("/trigger", { slot: SLOT_12 })).body;
  assert.equal(first.checksFailed, 0);
  assert.equal(first.storedNoTemplate, 0);
  assert.equal(first.storedBatchesIssued, 4);
  assert.equal(first.storedCreated, 4, "2 fabric, 1 plywood, the store");

  const second = (await send("/trigger", { slot: SLOT_16 })).body;
  assert.equal(second.storedCreated, 0);
  assert.equal(second.checksFailed, 0);

  const rows = (await send("", undefined, "GET")).body.data;
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((r) => r.sourceRmBatchId).filter(Boolean).sort(), ["b-mid", "b-old", "b-ply"]);
  const old = rows.find((r) => r.sourceRmBatchId === "b-old");
  assert.equal(old.subjectLabel, "FAB-1 · Test fabric · received 2026-05-01 · 100d in store · GRN-TEST-001");
  assert.equal(old.sourceBatchAgeDays, 100);
  assert.equal(old.sourceGrnNo, "GRN-TEST-001");
  assert.equal(old.rmCheckKind, "STORED");
  assert.equal(old.items.length, 1);
  assert.equal(new Set(rows.map((r) => r.inspectionNo)).size, 4);
});

test("a day on which nothing was drawn has no stored checks and no failure", needsSqlite, async () => {
  const { send } = world();
  const r = (await send("/trigger", { slot: "2026-08-10T04:00:00.000Z" })).body;
  assert.equal(r.storedCreated, 0);
  assert.equal(r.storedBatchesIssued, 0);
  assert.equal(r.checksFailed, 0);
});

test("a FAIL tags the batch and leaves its stock alone; a skip is kept", needsSqlite, async () => {
  const { lite, send } = world();
  await send("/trigger", { slot: SLOT_12 });
  const rows = (await send("", undefined, "GET")).body.data;
  const [a, b, c] = rows;
  const answer = (row, result, extra = {}) => ({ subjectType: row.subjectType, subjectId: row.subjectId, subjectLabel: row.subjectLabel, items: [{ id: row.items[0].id, result, ...extra }] });

  assert.equal((await send(`/${a.id}/start`, {})).status, 200);
  assert.equal((await send(`/${a.id}/complete`, answer(a, "PASS"))).body.data.result, "PASS");
  const failed = (await send(`/${b.id}/complete`, answer(b, "FAIL", { notes: "wet", photoUrl: "data:image/jpeg;base64,AAAA" }))).body;
  assert.equal(failed.data.result, "FAIL");
  assert.deepEqual(failed.sideEffects, { tagsCreated: 1, jobCardReset: false });
  assert.equal((await send(`/${c.id}/skip`, { reason: "not on the rack" })).body.data.status, "SKIPPED");

  assert.deepEqual(lite.all("SELECT COUNT(*) AS n FROM rm_batches WHERE remainingQty <> 8").map((r) => Number(r.n)), [0]);
  assert.equal(lite.all("SELECT subjectId FROM qc_tags")[0].subjectId, b.subjectId);
  // A finished or skipped check is not raised again the same day.
  assert.equal((await send("/trigger", { slot: SLOT_16 })).body.storedCreated, 0);
});

test("a question that fails is counted in the reply", needsSqlite, async () => {
  const { lite, send } = world();
  lite.sqlite.exec("DROP TABLE cost_ledger");
  const r = (await send("/trigger", { slot: SLOT_12 })).body;
  assert.equal(r.ok, true);
  assert.equal(r.checksFailed, 1);
  assert.equal(r.storedCreated, 0);
});

test("when the already-checked question fails, a second run raises nothing twice", needsSqlite, async () => {
  const { lite, send } = world();
  await send("/trigger", { slot: SLOT_12 });
  const prepare = lite.DB.prepare.bind(lite.DB);
  lite.DB.prepare = (sql) => {
    if (sql.includes("rm_check_kind = 'STORED' AND inspectionDate")) throw new Error("no answer");
    return prepare(sql);
  };
  const r = (await send("/trigger", { slot: SLOT_16 })).body;
  assert.equal(r.checksFailed, 1);
  assert.equal(r.storedCreated, 0);
});

test("without the stored checklists the reply says how many checks had none", needsSqlite, async () => {
  const { lite, send } = world();
  lite.sqlite.exec("DELETE FROM qc_templates WHERE id <> 'qct-st-warehouse'");
  const r = (await send("/trigger", { slot: SLOT_12 })).body;
  assert.equal(r.storedNoTemplate, 4, "one per batch drawn");
  assert.equal(r.storedCreated, 1, "the store");
  assert.equal(r.checksFailed, 0);
});
