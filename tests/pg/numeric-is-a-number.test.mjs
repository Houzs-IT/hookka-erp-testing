// On live, prices are NUMERIC columns; Postgres sends those as text ("1000.0000").
// Saving a supplier's price list line without moving the price must not write a price
// change nor move its effective date (made-up data, real Postgres).
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";
import { pgTestUrl } from "./_url.mjs";

const { db, call } = wholeApp();
const run = (sql, ...a) => db.raw.prepare(sql).run(...a);
const { getSql } = await import("../../src/api/lib/db-pg.ts");
const { SupabaseAdapter } = await import("../../src/api/lib/supabase-compat.ts");
const DB = new SupabaseAdapter(getSql(pgTestUrl(db.database)));

test("a NUMERIC column, and the SUM of a bigint, arrive as numbers; an empty one stays empty", async () => {
  const r = await DB.prepare("SELECT 1000.0000::numeric AS price, (-0.25)::numeric AS less, SUM(x)::numeric AS total, NULL::numeric AS none FROM (VALUES (2::bigint), (3::bigint)) v(x)").first();
  assert.deepEqual({ ...r }, { price: 1000, less: -0.25, total: 5, none: null });
});

test("a save that leaves the price alone writes no price change; one that moves it writes one", async () => {
  run("ALTER TABLE supplier_material_bindings ALTER COLUMN unit_price TYPE numeric(14,4)");
  run("INSERT INTO suppliers (id, code, name) VALUES ('s1', 'S-1', 'Mill')");
  run("INSERT INTO raw_materials (id, item_code, description, item_group, base_uom) VALUES ('m1', 'PLY-1', 'Ply', 'PLYWOOD', 'PCS')");
  const made = await call("POST", "/api/supplier-materials", { supplierId: "s1", materialCode: "PLY-1", materialName: "Ply", supplierSku: "X1", unitPrice: 1000, currency: "MYR", effectiveFrom: "2026-05-01" });
  assert.equal(made.status < 300, true, JSON.stringify(made.body));
  const id = made.body.data.id;
  const changes = () => Number(db.raw.prepare("SELECT COUNT(*) AS n FROM price_histories WHERE binding_id = ?").get(id).n);
  const before = changes();
  const same = await call("PUT", `/api/supplier-materials/${id}`, { unitPrice: 1000, moq: 5 });
  assert.equal(same.status, 200, JSON.stringify(same.body));
  assert.equal(same.body.data.unitPrice, 1000);
  assert.equal(changes(), before);
  assert.equal(db.raw.prepare("SELECT effective_from AS d FROM supplier_material_bindings WHERE id = ?").get(id).d, "2026-05-01");
  assert.equal((await call("PUT", `/api/supplier-materials/${id}`, { unitPrice: 1000.5 })).status, 200);
  assert.equal(changes(), before + 1);
});
