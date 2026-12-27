// The daily check on stored material, through the real trigger route and the real
// app on real Postgres, with the live table and column names and the checklists
// the migrations seed. Made-up materials.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SQL_ERROR, wholeApp } from "./_app.mjs";
import { runSync } from "./_sync.mjs";

const SECRET = "test-secret-at-least-16";
const { db, call } = wholeApp({ CRON_SECRET: SECRET });
for (const f of ["0215_qc_rm_per_receipt_and_fg_order_check", "0217_qc_stored_material_daily_check", "0220_qc_no_retained_sample"]) {
  runSync(db.database, readFileSync(`migrations-postgres/${f}.sql`, "utf8"));
}
const rows = (sql, ...a) => db.raw.prepare(sql).all(...a);

const DAY = "2026-08-09";
const materials = [["f", "FAB-1", "Test fabric", "S.M-FABR"], ["p", "PLY-1", "Test plywood", "PLYWOOD"], ["t", "STRIP-1", "Test wood strip", "B.OTHERS"], ["x", "MISC-1", "Test other", "NO-SUCH-GROUP"]];
const batches = [["b1", "f", "2026-05-01", "GRN"], ["b2", "f", "2026-06-01", "OPENING"], ["b3", "f", "2026-08-01", "OPENING"], ["b4", "p", "2026-07-10", "OPENING"], ["b5", "t", "2026-07-01", "ADJUSTMENT"], ["b6", "x", "2026-07-02", "OPENING"]];
db.raw.exec(`
  INSERT INTO grns (id, grn_number, supplier_id, supplier_name, receive_date, status) VALUES ('g1', 'GRN-TEST-001', 's1', 'Supplier One', '2026-05-01', 'POSTED');
  ${materials.map(([id, code, desc, group]) => `INSERT INTO raw_materials (id, item_code, description, item_group, base_uom, balance_qty, status, is_active) VALUES ('rm-${id}', '${code}', '${desc}', '${group}', 'PCS', 8, 'ACTIVE', 1);`).join("\n")}
  ${batches.map(([id, rm, received, source]) => `INSERT INTO rm_batches (id, rm_id, source, source_ref_id, received_date, original_qty, remaining_qty, unit_cost_sen) VALUES ('${id}', 'rm-${rm}', '${source}', ${source === "GRN" ? "'g1'" : "NULL"}, '${received}', 10, 8, 100);`).join("\n")}
  ${batches.map(([id, rm]) => `INSERT INTO cost_ledger (id, date, type, item_type, item_id, batch_id, qty, direction, unit_cost_sen, total_cost_sen) VALUES ('l-${id}', '${DAY}T04:00:00.000Z', 'RM_ISSUE', 'RM', 'rm-${rm}', '${id}', 1, 'OUT', 100, 100);`).join("\n")}`);

const trigger = async (slot) => {
  const body = { slot };
  const r = await call("POST", "/api/qc-pending/trigger", body, { "x-cron-secret": SECRET, "content-length": String(JSON.stringify(body).length) });
  assert.equal(r.status, 200, `${JSON.stringify(r.body)}\n${r.errors.join("\n")}`);
  return r;
};
const ok = (r) => {
  const said = `${r.status} ${JSON.stringify(r.body).slice(0, 700)}\n${r.errors.join("\n").slice(0, 2000)}`;
  assert.ok(r.status === 200, said);
  assert.deepEqual(r.errors.filter((e) => SQL_ERROR.test(e)), [], said);
  return r.body;
};

test("two runs on one day: the tasks once, with their material, age and goods receipt", async () => {
  const first = ok(await trigger(`${DAY}T04:00:00.000Z`));
  assert.deepEqual([first.storedCreated, first.storedBatchesIssued, first.checksFailed, first.storedNoTemplate], [6, 6, 0, 0], "2 fabric, plywood, wood, other, the store");
  assert.equal(ok(await trigger(`${DAY}T08:00:00.000Z`)).storedCreated, 0);
  const list = ok(await call("GET", "/api/qc-pending")).data;
  assert.equal(list.length, 6);
  assert.equal(new Set(list.map((r) => r.inspectionNo)).size, 6);
  const old = list.find((r) => r.sourceRmBatchId === "b1");
  assert.equal(old.subjectLabel, "FAB-1 · Test fabric · received 2026-05-01 · 100d in store · GRN-TEST-001");
  assert.deepEqual([old.sourceBatchAgeDays, old.sourceGrnNo, old.rmCheckKind, old.materialFamily], [100, "GRN-TEST-001", "STORED", "FABRIC"]);
  assert.ok(list.every((r) => r.items.length > 0));
  assert.ok(list.some((r) => r.templateId === "qct-st-warehouse" && r.sourceRmBatchId === ""));
  assert.ok(list.some((r) => r.templateId === "qct-st-timber"));
  assert.ok(list.some((r) => r.templateId === "qct-st-general" && r.sourceRmBatchId === "b6"));
});

test("a day with nothing drawn has none", async () => {
  const r = ok(await trigger("2026-08-10T04:00:00.000Z"));
  assert.deepEqual([r.storedCreated, r.storedBatchesIssued, r.checksFailed], [0, 0, 0]);
});

test("start, PASS, FAIL and skip; a FAIL is a tag and a defect, not a stock change", async () => {
  const [a, b, c] = ok(await call("GET", "/api/qc-pending")).data;
  const answer = (row, result, extra = {}) => ({
    subjectType: row.subjectType, subjectId: row.subjectId, subjectLabel: row.subjectLabel,
    items: row.items.map((i, n) => ({ id: i.id, result: n === 0 ? result : "PASS", ...(n === 0 ? extra : {}) })),
  });
  ok(await call("POST", `/api/qc-pending/${a.id}/start`, {}));
  assert.equal(ok(await call("POST", `/api/qc-pending/${a.id}/complete`, answer(a, "PASS"))).data.result, "PASS");
  const failed = ok(await call("POST", `/api/qc-pending/${b.id}/complete`, answer(b, "FAIL", { notes: "wet", photoUrl: "data:image/jpeg;base64,AAAA" })));
  assert.equal(failed.data.result, "FAIL");
  assert.deepEqual(failed.sideEffects, { tagsCreated: 1, jobCardReset: false });
  ok(await call("POST", `/api/qc-pending/${c.id}/skip`, { reason: "not on the rack" }));
  assert.equal(rows("SELECT COUNT(*) AS n FROM rm_batches WHERE remaining_qty <> 8")[0].n, 0);
  assert.equal(rows("SELECT COUNT(*) AS n FROM qc_tags")[0].n, 1);
  assert.equal(rows("SELECT COUNT(*) AS n FROM qc_defects")[0].n, 1);
  assert.equal(ok(await call("GET", "/api/qc-inspections")).data.length, 3);
  assert.equal(ok(await call("GET", "/api/qc-pending")).data.length, 3);
});

test("a question the database refuses is counted in the reply", async () => {
  db.raw.exec("ALTER TABLE raw_materials RENAME COLUMN description TO description_gone");
  const r = await trigger("2026-08-11T04:00:00.000Z");
  assert.equal(r.body.checksFailed, 1);
  assert.equal(r.body.storedCreated, 0);
});
