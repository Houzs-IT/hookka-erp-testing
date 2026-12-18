// ---------------------------------------------------------------------------
// sequence-lock-scope.test.mjs — owner 2026-12-15.
//
// 「我已经弄好 fabric cutting、sewing 和 wood cutting 了，这三个部门要 100% 跟着
//   流程」+「只有主管和办公室可以解锁」(option 1: Super Admin, Admin, Office,
//   Production; workers and operator leaders may not).
//
// The BOM rule itself is covered in sequence-lock.test.mjs; this pins only the
// two choices layered on top of it: which upstream departments hold a step back,
// and who may release it.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  coveringFabCut,
  enforcedSequenceBlockers,
  SEQUENCE_LOCK_ENFORCED_UPSTREAM,
  SEQUENCE_UNLOCK_ROLES,
} from "../src/api/lib/sequence-lock-scope.ts";

const card = (id, departmentCode, sequence, status, branchKey = "", wipKey = "SOFA", wipType = "") => ({
  id,
  departmentCode,
  sequence,
  status,
  branchKey,
  wipKey,
  wipType,
});
const depts = (blockers) => blockers.map((b) => b.departmentCode).sort();

test("exactly the three cleaned departments are enforced", () => {
  assert.deepEqual([...SEQUENCE_LOCK_ENFORCED_UPSTREAM].sort(), ["FAB_CUT", "FAB_SEW", "WOOD_CUT"]);
});

test("Fabric Sewing waits for Fabric Cutting", () => {
  const cards = [card("c", "FAB_CUT", 0, "WAITING", "F"), card("s", "FAB_SEW", 1, "WAITING", "F")];
  assert.deepEqual(depts(enforcedSequenceBlockers(cards[1], cards)), ["FAB_CUT"]);
  cards[0].status = "COMPLETED";
  assert.equal(enforcedSequenceBlockers(cards[1], cards).length, 0);
});

test("the step after Fabric Sewing waits for Fabric Sewing", () => {
  const cards = [
    card("c", "FAB_CUT", 0, "COMPLETED", "F"),
    card("s", "FAB_SEW", 1, "IN_PROGRESS", "F"),
    card("f", "FOAM", 2, "WAITING", "F"),
  ];
  assert.deepEqual(depts(enforcedSequenceBlockers(cards[2], cards)), ["FAB_SEW"]);
});

test("Framing waits for Wood Cutting", () => {
  const cards = [card("w", "WOOD_CUT", 0, "WAITING", "W"), card("fr", "FRAMING", 1, "WAITING", "W")];
  assert.deepEqual(depts(enforcedSequenceBlockers(cards[1], cards)), ["WOOD_CUT"]);
});

test("a step waiting only on a department not cleaned yet is NOT held", () => {
  // Upholstery converges the fabric branch (terminal FAB_SEW, done) and the
  // frame branch (terminal WEBBING, open). Webbing is not enforced yet.
  const cards = [
    card("s", "FAB_SEW", 1, "COMPLETED", "F"),
    card("w", "WOOD_CUT", 0, "COMPLETED", "W"),
    card("wb", "WEBBING", 2, "WAITING", "W"),
    card("u", "UPHOLSTERY", 3, "WAITING", ""),
  ];
  assert.equal(enforcedSequenceBlockers(cards[3], cards).length, 0);
});

test("a convergence step is held when an enforced branch terminal is open", () => {
  const cards = [
    card("s", "FAB_SEW", 1, "WAITING", "F"),
    card("wb", "WEBBING", 2, "WAITING", "W"),
    card("u", "UPHOLSTERY", 3, "WAITING", ""),
  ];
  assert.deepEqual(depts(enforcedSequenceBlockers(cards[2], cards)), ["FAB_SEW"]);
});

// Owner 2026-12-18: lock bedframe Framing too. Bedframe BOM (DIVAN, HEADBOARD):
// WOOD_CUT -> FRAMING -> WEBBING (bom-wip-breakdown.ts:275-277). Sofa BOM has the
// same FRAMING step (bom-wip-breakdown.ts:281-284), so the edge is bedframe-only.
test("bedframe: the step after Framing waits for Framing", () => {
  const cards = [
    card("w", "WOOD_CUT", 0, "COMPLETED", "W", "B", "DIVAN"),
    card("fr", "FRAMING", 1, "IN_PROGRESS", "W", "B", "DIVAN"),
    card("wb", "WEBBING", 2, "WAITING", "W", "B", "DIVAN"),
  ];
  assert.deepEqual(depts(enforcedSequenceBlockers(cards[2], cards)), ["FRAMING"]);
  cards[1].status = "COMPLETED";
  assert.equal(enforcedSequenceBlockers(cards[2], cards).length, 0);
});

test("sofa: Framing is not an enforced edge, so a sofa Webbing is not held by it", () => {
  const cards = [
    card("fr", "FRAMING", 1, "IN_PROGRESS", "W", "S", "SOFA_BASE"),
    card("wb", "WEBBING", 2, "WAITING", "W", "S", "SOFA_BASE"),
  ];
  assert.equal(enforcedSequenceBlockers(cards[1], cards).length, 0);
});

test("Wood Cutting never waits for the fabric line", () => {
  const cards = [card("c", "FAB_CUT", 0, "WAITING", "F"), card("w", "WOOD_CUT", 0, "WAITING", "W")];
  assert.equal(enforcedSequenceBlockers(cards[1], cards).length, 0);
});

test("only Super Admin, Admin, Office and Production may release the lock", () => {
  assert.deepEqual([...SEQUENCE_UNLOCK_ROLES].sort(), ["ADMIN", "OFFICE", "PRODUCTION", "SUPER_ADMIN"]);
});

test("the server gate: a worker-portal scan can never release; the roles set decides", () => {
  const src = readFileSync("src/api/routes/production-orders/_helpers.ts", "utf8");
  const fn = src.slice(src.indexOf("export function canSequenceUnlock("), src.indexOf("const SEQUENCE_DONE"));
  assert.match(fn, /if \(actor\.kind !== "USER"\) return false;/);
  assert.match(fn, /SEQUENCE_UNLOCK_ROLES\.has\(role\)/);
  assert.equal(/ANYONE/.test(fn), false, "the shadow-mode 'anyone may unlock' switch is gone");
});

test("the unlock report is closed to everyone outside the unlock roles", () => {
  const src = readFileSync("src/api/routes/production-orders.ts", "utf8");
  const h = src.slice(src.indexOf('app.get("/sequence-unlocks"'), src.indexOf('app.get("/sequence-unlocks"') + 900);
  assert.match(h, /if \(!SEQUENCE_UNLOCK_ROLES\.has\(role\)\)/);
});

// ---------------------------------------------------------------------------
// Fab Cut -> Fab Sew across the Option C merge. Shapes copied from the live
// orders SO-2612-214-01 / -02 (2026-12-15): one merged Fab Cut card on -01
// keyed `{SO}::{base model}::{fabric}::FAB_CUT` cuts the fabric of BOTH orders,
// and no Fab Sew card shares its wipKey — so before this fix every Fab Sew card
// on a real sofa read "waits for nothing" while Fab Cut was still open.
// ---------------------------------------------------------------------------
const FC = { id: "jc-fc-so-SO-2612-214-5562-NX007", departmentCode: "FAB_CUT", sequence: 0, status: "WAITING",
  wipKey: "SO-2612-214::5562::NX007::FAB_CUT", branchKey: "" };
const anchor = { id: "pord-so-ac7baed2-01", itemCategory: "SOFA", companySOId: "SO-2612-214", salesOrderId: "so-ac7baed2",
  productCode: "5562-1A(LHF)", fabricCode: "NX007" };
const sibling = { ...anchor, id: "pord-so-ac7baed2-02", productCode: "5562-1B(RHF)" };
const sew = (id, wipType) => ({ id, departmentCode: "FAB_SEW", sequence: 1, status: "WAITING",
  wipKey: `5562-1B(RHF)::0::${wipType}::x`, branchKey: `${wipType} {FABRIC}` });

test("a sofa's Fab Sew waits for the merged Fab Cut card, on the anchor order AND its sibling", () => {
  for (const order of [anchor, sibling]) {
    const own = [sew(`${order.id}-sew-base`, "SOFA_BASE"), sew(`${order.id}-sew-cushion`, "SOFA_CUSHION")];
    const cards = [...own, ...coveringFabCut(order, [FC])];
    for (const jc of own) {
      assert.deepEqual(enforcedSequenceBlockers(jc, cards).map((b) => b.id), [FC.id], `${order.id} ${jc.id}`);
    }
  }
});

test("once Fab Cut is completed (or cancelled), Fab Sew is free", () => {
  for (const status of ["COMPLETED", "TRANSFERRED", "CANCELLED"]) {
    const cards = [sew("s1", "SOFA_BASE"), { ...FC, status }];
    assert.deepEqual(enforcedSequenceBlockers(cards[0], cards), [], status);
  }
});

test("the merged Fab Cut covers only the same SO, fabric and base model", () => {
  assert.equal(coveringFabCut({ ...sibling, fabricCode: "NX008" }, [FC]).length, 0, "other fabric");
  assert.equal(coveringFabCut({ ...sibling, companySOId: "SO-2612-215", salesOrderId: "so-x" }, [FC]).length, 0, "other SO");
  assert.equal(coveringFabCut({ ...sibling, productCode: "5530-1A(LHF)" }, [FC]).length, 0, "other model");
  assert.equal(coveringFabCut({ ...sibling, productCode: "5530-1A(LHF)", baseModel: "5562" }, [FC]).length, 1, "BOM base model wins");
});

test("a bedframe's merged Fab Cut is keyed by its own order", () => {
  const bf = { id: "pord-bf-1", itemCategory: "BEDFRAME", companySOId: "SO-1", productCode: "1013-(Q)", fabricCode: "F1" };
  const bfFc = { ...FC, id: "jc-fc-po-pord-bf-1", wipKey: "pord-bf-1::1013::F1::FAB_CUT" };
  const other = { ...FC, id: "jc-fc-po-pord-bf-2", wipKey: "pord-bf-2::1013::F1::FAB_CUT" };
  assert.deepEqual(coveringFabCut(bf, [bfFc, other]).map((x) => x.id), [bfFc.id]);
});

test("only Fab Sew gets the merged Fab Cut edge; nothing else downstream is held by it directly", () => {
  const cards = [{ id: "u", departmentCode: "UPHOLSTERY", sequence: 7, status: "WAITING", wipKey: "W", branchKey: "" }, FC,
    { id: "w", departmentCode: "WOOD_CUT", sequence: 2, status: "WAITING", wipKey: "W", branchKey: "(Foam)" }];
  assert.ok(!enforcedSequenceBlockers(cards[0], cards).some((b) => b.id === FC.id));
  assert.deepEqual(enforcedSequenceBlockers(cards[2], cards), []);
});

test("server gate, race re-check and desktop padlock all add the covering Fab Cut", () => {
  const helpers = readFileSync(new URL("../src/api/routes/production-orders/_helpers.ts", import.meta.url), "utf8");
  assert.match(helpers, /all = await withCoveringFabCut\(db, productionOrderId, all\);/);
  assert.match(helpers, /const all = await withCoveringFabCut\(db, jc\.productionOrderId \?\? "", res\.results \?\? \[\]\);/);
  const page = readFileSync(new URL("../src/pages/production/index.tsx", import.meta.url), "utf8");
  assert.match(page, /coveringFabCut\(o as unknown as Parameters<typeof coveringFabCut>\[0\], mergedFc\)/);
});
