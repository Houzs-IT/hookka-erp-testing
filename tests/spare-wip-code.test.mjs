// The spare picker must produce EXACTLY the code the job card of a matching new
// order gets, for every product shape and every department (owner 2026-12-23).
// The job cards here come out of the real production builder.
import test from "node:test";
import assert from "node:assert/strict";
import { hasSqlite, openDb, seed, confirmOrder, catalog, CONFIG, PRODUCTS } from "./_spare-wip-db.mjs";
import { modelOptions, spareModels } from "../src/api/lib/spare-wip-store.ts";
import { resolveSpareLine, partFromWipKey } from "../src/api/lib/spare-wip.ts";
import { resolveWipTokens } from "../src/api/lib/bom-wip-breakdown.ts";
import { computeExpectedJcs } from "../src/api/lib/expected-job-cards.ts";

const cat = catalog();
const opts = (category, model) => modelOptions(cat, category, model, CONFIG.sofaSizes);
const ORDER = { divan: 8, gap: 40, leg: 6 };

/** Every offered part and department of one product, as (part, dept, code). */
function pickedCodes(product, size) {
  const o = opts(product.category, product.baseModel);
  const out = [];
  for (const part of o.parts) {
    if (!part.products.some((p) => p.code === product.code)) continue;
    for (const d of part.depts) {
      const r = resolveSpareLine(o, cat.boms, {
        partId: part.id, deptCode: d.deptCode, sizeCode: size, fabricCode: "BF-1",
        divanHeightInches: ORDER.divan, totalHeightInches: ORDER.divan + ORDER.gap + ORDER.leg,
      });
      assert.ok(r.spec, `${product.code} ${part.name} ${d.deptCode}: ${r.error?.message}`);
      out.push({ part, dept: d, spec: r.spec });
    }
  }
  return out;
}

const buildable = PRODUCTS.filter((p) => cat.boms.has(p.code) && !["NOSTEPS", "5599-1C"].includes(p.code));

for (const p of buildable) {
  test(`${p.code}: picker code = job card code at every department`, { skip: !hasSqlite && "needs node:sqlite" }, async () => {
    const db = openDb();
    seed(db);
    const size = p.category === "SOFA" ? "28" : p.sizeCode;
    const [poId] = await confirmOrder(db, "x", [{ code: p.code, size, ...ORDER }]);
    const cards = db.raw.prepare("SELECT * FROM job_cards WHERE production_order_id = ?").all(poId);
    const picked = pickedCodes(p, size);
    let compared = 0;
    for (const c of cards) {
      const part = partFromWipKey(c.wip_key, p.baseModel);
      if (!part || ["PACKING", "FAB_CUT"].includes(c.department_code)) continue;
      const hit = picked.find((x) => x.spec.wipType === c.wip_type && x.spec.partName === part.partName && x.spec.deptCode === c.department_code);
      assert.ok(hit, `${p.code}: nothing to pick for ${c.wip_label} (${c.department_code})`);
      assert.equal(hit.spec.wipCode, c.wip_label);
      compared++;
    }
    assert.equal(compared, picked.length, "the picker offers nothing an order would not make");
    assert.ok(compared > 0);
  });
}

test("the same check without a database (also runs on CI)", () => {
  for (const p of buildable) {
    const size = p.category === "SOFA" ? "28" : p.sizeCode;
    const bom = cat.boms.get(p.code);
    const cards = computeExpectedJcs(
      { productCode: p.code, quantity: 1, sizeCode: size, sizeLabel: p.sizeLabel || size, fabricCode: "BF-1", divanHeightInches: 8, gapInches: 40, legHeightInches: 6 },
      bom,
    );
    for (const x of pickedCodes(p, size)) {
      assert.ok(
        cards.some((c) => c.deptCode === x.spec.deptCode && c.wipType === x.spec.wipType && c.wipLabel === x.spec.wipCode),
        `${x.spec.wipCode} is not a job card of ${p.code}`,
      );
    }
  }
});

test("known codes, letter for letter", () => {
  const code = (category, model, partName, deptCode, extra = {}, product) => {
    const o = opts(category, model);
    const part = o.parts.find((x) => x.partName === partName && (!product || x.products[0].code === product));
    return resolveSpareLine(o, cat.boms, { partId: part.id, deptCode, ...extra }).spec.wipCode;
  };
  assert.equal(code("SOFA", "5531", "Back Cushion", "WOOD_CUT", { sizeCode: "28" }), "5531 -Back Cushion 28 (WC)");
  assert.equal(code("SOFA", "5531", "Back Cushion", "WOOD_CUT", { anySize: true }), "5531 -Back Cushion (WC)");
  assert.equal(code("SOFA", "5530", "Base", "FRAMING", { sizeCode: "28" }, "5530-2A(LHF)"), "5530-2A(LHF) -Base 28 (Frame)");
  assert.equal(code("SOFA", "5530", "Left Arm", "FOAM"), "5530 -Left Arm (Foam)");
  assert.equal(code("BEDFRAME", "1003", "Divan", "WEBBING", { sizeCode: "Q", divanHeightInches: 8 }), '8" Divan- 5FT Foam');
  assert.equal(code("BEDFRAME", "1003", "HB", "WOOD_CUT", { sizeCode: "K", totalHeightInches: 54 }), '1003-(K) -HB 54" (WD)');
});

test("the on-screen preview is the same text as the saved code", () => {
  for (const p of buildable) {
    const size = p.category === "SOFA" ? "28" : p.sizeCode;
    for (const { dept, spec } of pickedCodes(p, size)) {
      const preview = resolveWipTokens(dept.template, {
        productCode: spec.productCode, model: cat.boms.get(spec.productCode).baseModel, sizeCode: spec.sizeCode, sizeLabel: spec.sizeLabel,
        fabricCode: spec.fabricCode, divanHeightInches: 8, gapInches: 46, legHeightInches: 0,
      });
      assert.equal(preview, spec.wipCode);
    }
  }
});

test("which departments ask for what", () => {
  const cushion = opts("SOFA", "5531").parts.find((p) => p.partName === "Back Cushion");
  const at = (part, d) => part.depts.find((x) => x.deptCode === d);
  assert.equal(at(cushion, "WOOD_CUT").anySizeAllowed, true);
  assert.equal(at(cushion, "FRAMING").anySizeAllowed, false);
  const seat = opts("SOFA", "5531").parts.filter((p) => p.partName === "Base");
  assert.ok(seat.length > 0 && seat.every((p) => at(p, "WOOD_CUT").anySizeAllowed), "a base has no size at Wood Cut either");
  assert.ok(seat.every((p) => !at(p, "FRAMING").anySizeAllowed));
  assert.equal(at(cushion, "FIBRE").needsFabric, true);
  assert.equal(at(cushion, "FAB_CUT"), undefined);
  const arm = opts("SOFA", "5531").parts.find((p) => p.partName === "Left Arm");
  assert.ok(arm.depts.every((d) => !d.needsSize), "arm codes carry no size anywhere");
  const hb = opts("BEDFRAME", "1003").parts.find((p) => p.partName === "HB");
  assert.deepEqual([at(hb, "WEBBING").needsSize, at(hb, "WEBBING").needsTotalHeight, at(hb, "WEBBING").needsFabric], [true, true, false]);
  assert.equal(at(hb, "FOAM").needsFabric, true);
  assert.equal(opts("BEDFRAME", "1003").parts.find((p) => p.partName === "Divan").pcsPerSet, 2);
});

test("products without a usable BOM are listed with the reason, not offered", () => {
  assert.deepEqual(opts("SOFA", "5543").parts, []);
  assert.match(opts("SOFA", "5543").notOffered[0].reason, /No active BOM/);
  assert.match(opts("ACCESSORY", "NOSTEPS").notOffered[0].reason, /no parts and no steps/);
  assert.match(opts("SOFA", "5599").notOffered[0].reason, /cannot fill in/);
  assert.ok(spareModels(cat).some((m) => m.model === "SB02"));
});

test("a combination no BOM makes is refused in plain English", () => {
  const o = opts("SOFA", "5531");
  const cushion = o.parts.find((p) => p.partName === "Back Cushion");
  const r = (pick) => resolveSpareLine(o, cat.boms, pick).error;
  assert.deepEqual(r({ partId: "nope", deptCode: "FOAM" }).field, "part");
  assert.match(r({ partId: cushion.id, deptCode: "PACKING" }).message, /does not go through Packing/);
  assert.match(r({ partId: cushion.id, deptCode: "FRAMING" }).message, /Pick a size/);
  assert.match(r({ partId: cushion.id, deptCode: "FRAMING", sizeCode: "99" }).message, /not on the sofa size list/);
  assert.match(r({ partId: cushion.id, deptCode: "FRAMING", anySize: true }).message, /needs a size/);
  assert.match(r({ partId: cushion.id, deptCode: "FIBRE", sizeCode: "28" }).message, /Pick the fabric/);
});

test("a sofa without a seat size: the picker's DEFAULT gives the code without one, as the job cards have it", () => {
  const o = modelOptions(cat, "SOFA", "5531", [...CONFIG.sofaSizes, "DEFAULT"]);
  const base = o.parts.find((p) => p.partName === "Base");
  const { spec } = resolveSpareLine(o, cat.boms, { partId: base.id, deptCode: "FRAMING", sizeCode: "DEFAULT" });
  assert.deepEqual([spec.sizeCode, spec.sizeLabel, spec.anySize], ["", "", false]);
  assert.equal(spec.wipCode, `${base.products[0].code} -Base (Frame)`);
});
