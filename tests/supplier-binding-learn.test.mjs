// ---------------------------------------------------------------------------
// supplier-binding-learn.test.mjs — remember what a human already worked out.
//
// `supplier_material_bindings` had exactly ONE writer — the maintenance page —
// so when an operator resolved a scanned line to an internal code and created
// the PI or GRN, that decision went nowhere. The same supplier document next
// month arrived unrecognised and was picked by hand again. That, not the
// matching algorithm, was the real reason manual picking never stopped.
//
// The rules this holds:
//   • commercial terms on an EXISTING binding are never rewritten by a scan —
//     price, lead time and MOQ are negotiated, not observed;
//   • a blank lookup key on an existing row may be filled in, so a binding
//     gains a second way to be found without losing the first;
//   • a line missing either half teaches nothing;
//   • learning must never be able to fail a document.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";

import { learnSupplierBindings } from "../src/api/lib/supplier-binding-learn.ts";
import { sqliteD1, needsSqlite } from "./_sqlite-d1.mjs";

const DDL = `
CREATE TABLE raw_materials (id TEXT PRIMARY KEY, itemCode TEXT, description TEXT, isActive INTEGER, orgId TEXT);
CREATE TABLE supplier_material_bindings (id TEXT PRIMARY KEY, orgId TEXT, supplierId TEXT, materialCode TEXT, materialName TEXT, supplierSku TEXT, supplierDescription TEXT,
  unitPrice REAL, currency TEXT, leadTimeDays INTEGER, paymentTerms TEXT, moq INTEGER, isMainSupplier INTEGER, made_from TEXT);
`;
const FROM = { orgId: "hookka", document: "PI-2601-001" };
const PLY = { itemCode: "PLY-9-48-AB", description: "PLYWOOD 9MM 4X8 AB" };

/** Every test material is real and active unless the case says otherwise. */
function makeDb(existingRows = [], materials = [PLY, { itemCode: "A-1" }, { itemCode: "A-2" }, { itemCode: "A-3" }]) {
  const db = sqliteD1(DDL, {
    raw_materials: materials.map((m) => ({ id: `rm-${m.itemCode}`, description: `${m.itemCode} material`, isActive: 1, ...m })),
    supplier_material_bindings: existingRows.map((r) => ({ orgId: "hookka", materialName: r.materialCode, unitPrice: 2500, currency: "MYR", leadTimeDays: 3, moq: 20, isMainSupplier: 1, ...r })),
  });
  return { ...db, rows: () => db.all("SELECT * FROM supplier_material_bindings ORDER BY materialCode") };
}
const learn = (db, lines, supplierId = "sup-1") => learnSupplierBindings(db.DB, supplierId, lines, FROM);

test("a resolved line becomes a binding, without a price or invented terms", needsSqlite, async () => {
  const db = makeDb();
  const r = await learn(db, [{ materialCode: "PLY-9-48-AB", supplierSku: "", supplierDescription: "9MM 4' X 8' PLYWOOD AB" }]);
  assert.equal(r.created, 1);
  assert.deepEqual(r.learned, [{ item: "PLY-9-48-AB", supplierCode: "", supplierWording: "9MM 4' X 8' PLYWOOD AB" }]);
  const [b] = db.rows();
  assert.equal(b.supplierId, "sup-1");
  assert.equal(b.materialCode, "PLY-9-48-AB");
  assert.equal(b.materialName, "PLYWOOD 9MM 4X8 AB");
  assert.equal(b.supplierSku, "", "this supplier prints no code — the description is the key");
  assert.equal(b.supplierDescription, "9MM 4' X 8' PLYWOOD AB");
  assert.deepEqual([Number(b.unitPrice), b.leadTimeDays, b.moq, b.isMainSupplier], [0, 0, 0, 0]);
  assert.equal(b.made_from, "PI-2601-001");
});

test("a line missing either half teaches nothing", needsSqlite, async () => {
  const db = makeDb();
  await learn(db, [{ materialCode: "", supplierDescription: "SOMETHING UNRESOLVED" }]);
  await learn(db, [{ materialCode: "PLY-9-48-AB", supplierSku: "", supplierDescription: "" }]);
  assert.deepEqual(db.rows(), []);
});

test("an existing binding keeps its commercial terms; only a blank key is filled in", needsSqlite, async () => {
  const db = makeDb([{ id: "b1", supplierId: "sup-1", materialCode: "PLY-9-48-AB", supplierSku: "AW-PLY-9", supplierDescription: "" }]);
  const line = { materialCode: "PLY-9-48-AB", supplierSku: "OTHER-9", supplierDescription: "9MM 4' X 8' PLYWOOD AB" };
  assert.equal((await learn(db, [line])).enriched, 1);
  const again = await learn(db, [line]);
  assert.deepEqual([again.created, again.enriched], [0, 0]);
  const [b, ...more] = db.rows();
  assert.equal(more.length, 0, "never a second row");
  assert.equal(b.supplierSku, "AW-PLY-9", "the existing key must survive");
  assert.equal(b.supplierDescription, "9MM 4' X 8' PLYWOOD AB", "and the missing one is added");
  assert.deepEqual([Number(b.unitPrice), b.leadTimeDays, b.moq, b.isMainSupplier], [2500, 3, 20, 1]);
});

test("the same material billed twice is learned once", needsSqlite, async () => {
  const db = makeDb();
  const line = { materialCode: "PLY-9-48-AB", supplierDescription: "9MM 4' X 8' PLYWOOD AB" };
  assert.equal((await learn(db, [line, { ...line, materialCode: "ply 9-48 ab" }])).created, 1);
  assert.equal(db.rows().length, 1);
});

test("an uncorroborated match does not teach; everything else does — the flag is opt-out", needsSqlite, async () => {
  // The scanner's weakest tier reads text against the WHOLE catalogue, with no
  // PO line and no history with this supplier behind it. A binding resolves
  // silently on every future document and is no longer flagged as a guess, so
  // learning a wrong one turns a visible mistake into an invisible one.
  const db = makeDb();
  const r = await learn(db, [
    { materialCode: "A-1", supplierDescription: "THING ONE" },
    { materialCode: "A-2", supplierDescription: "THING TWO", learnable: true },
    { materialCode: "A-3", supplierDescription: "THING THREE", learnable: false },
  ]);
  assert.equal(r.created, 2);
  assert.deepEqual(db.rows().map((b) => b.materialCode), ["A-1", "A-2"]);
});

test("no supplier means nothing is learned", needsSqlite, async () => {
  const db = makeDb();
  assert.equal((await learn(db, [{ materialCode: "A-1", supplierSku: "Y-1" }], "")).created, 0);
  assert.deepEqual(db.rows(), []);
});

test("a database failure never propagates", async () => {
  // The document is the operator's work; a lost binding costs one future
  // auto-match. The former must never be sacrificed for the latter.
  const boom = () => { throw new Error("boom"); };
  const r = await learnSupplierBindings({ prepare: boom, batch: boom }, "sup-1", [{ materialCode: "PLY-9-48-AB", supplierDescription: "PLYWOOD" }], FROM);
  assert.equal(r.created, 0);
  assert.ok(r.skipped >= 1, "the failure is counted, not thrown");
});

test("a code that names no ACTIVE material is never learned", needsSqlite, async () => {
  // A binding that points at nothing vanishes from every candidate set and from
  // the Internal Code dropdown, while the Supplier SKU dropdown still lists it.
  const db = makeDb([], [{ ...PLY, isActive: 0 }]);
  const r = await learn(db, [
    { materialCode: "18MM 4' X 8'", supplierDescription: "18MM 4' X 8' PLYWOOD" },
    { materialCode: "PLY-9-48-AB", supplierSku: "AW-9" },
  ]);
  assert.equal(r.created, 0);
  assert.deepEqual(db.rows(), []);
  assert.ok(r.skipped >= 1);
});
