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
  SEQUENCE_LOCK_BEDFRAME_ONLY_UPSTREAM,
  SEQUENCE_LOCK_ENFORCED_UPSTREAM,
  SEQUENCE_LOCK_SOFA_ONLY_UPSTREAM,
  SEQUENCE_UNLOCK_ROLES,
} from "../src/api/lib/sequence-lock-scope.ts";
import { gateJobCardSequence } from "../src/api/routes/production-orders/_helpers.ts";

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

test("exactly the three cleaned departments are enforced for every category", () => {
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

// ---------------------------------------------------------------------------
// Owner 2026-12-23: the sofa line is locked (FRAMING, WEBBING, FOAM_CUTTING,
// FOAM). Decided by the ORDER's itemCategory, because pillow BOMs are rooted at
// SOFA_CUSHION and must not change.
// ---------------------------------------------------------------------------
// The sofa BOM as bom-wip-breakdown.ts stamps it; `open` = the cards not done.
const SOFA_LINE = [
  ["FAB_SEW", 1, "fabric"], ["WOOD_CUT", 2, "foam"], ["FRAMING", 3, "foam"], ["WEBBING", 4, "foam"],
  ["FOAM_CUTTING", 5, "foam"], ["FOAM", 6, "foam"], ["UPHOLSTERY", 8, ""], ["PACKING", 9, ""],
];
const line = (steps, wipType, open) =>
  steps.map(([d, seq, branch]) => card(d, d, seq, open.includes(d) ? "WAITING" : "COMPLETED", branch, "K", wipType));
const held = (dept, cards, category) =>
  depts(enforcedSequenceBlockers(cards.find((c) => c.id === dept), cards, category));

test("the category-only sets are exactly these; Upholstery is in none of them", () => {
  assert.deepEqual([...SEQUENCE_LOCK_SOFA_ONLY_UPSTREAM].sort(), ["FOAM", "FOAM_CUTTING", "FRAMING", "WEBBING"]);
  assert.deepEqual([...SEQUENCE_LOCK_BEDFRAME_ONLY_UPSTREAM].sort(), ["FOAM", "FOAM_CUTTING", "FRAMING", "WEBBING"]);
});

test("sofa: Webbing waits for Framing", () => {
  for (const wipType of ["SOFA_BASE", "SOFA_CUSHION", "SOFA_ARMREST", "SOFA_HEADREST"]) {
    assert.deepEqual(held("WEBBING", line(SOFA_LINE, wipType, ["FRAMING", "WEBBING"]), "SOFA"), ["FRAMING"], wipType);
    assert.deepEqual(held("WEBBING", line(SOFA_LINE, wipType, ["WEBBING"]), "SOFA"), [], wipType);
  }
});

test("sofa: Foam Bonding waits for Webbing AND Foam Cutting", () => {
  const foam = (...open) => held("FOAM", line(SOFA_LINE, "SOFA_BASE", [...open, "FOAM"]), "SOFA");
  assert.deepEqual(foam("WEBBING", "FOAM_CUTTING"), ["FOAM_CUTTING", "WEBBING"]);
  assert.deepEqual(foam("WEBBING"), ["WEBBING"]);
  assert.deepEqual(foam("FOAM_CUTTING"), ["FOAM_CUTTING"]);
  assert.deepEqual(foam(), []);
});

test("sofa: Foam Cutting is never held, even with the whole frame line open", () => {
  const cards = line(SOFA_LINE, "SOFA_BASE", SOFA_LINE.map(([d]) => d));
  assert.deepEqual(held("FOAM_CUTTING", cards, "SOFA"), []);
});

test("sofa: Upholstery waits for Foam Bonding; Packing is not held by Upholstery", () => {
  assert.deepEqual(held("UPHOLSTERY", line(SOFA_LINE, "SOFA_BASE", ["FOAM", "UPHOLSTERY"]), "SOFA"), ["FOAM"]);
  assert.deepEqual(held("PACKING", line(SOFA_LINE, "SOFA_BASE", ["UPHOLSTERY", "PACKING"]), "SOFA"), []);
});

test("bedframe headboard: the whole line is held, Packing is not", () => {
  // Headboard: FAB_SEW -> FOAM_CUTTING -> FOAM beside WOOD_CUT -> FRAMING -> WEBBING.
  const HEADBOARD = [
    ["FAB_SEW", 1, "foam"], ["FOAM_CUTTING", 2, "foam"], ["FOAM", 3, "foam"], ["WOOD_CUT", 5, "frame"],
    ["FRAMING", 6, "frame"], ["WEBBING", 7, "frame"], ["UPHOLSTERY", 8, ""], ["PACKING", 9, ""],
  ];
  const all = (open) => line(HEADBOARD, "HEADBOARD", open);
  assert.deepEqual(held("WEBBING", all(["FRAMING", "WEBBING"]), "BEDFRAME"), ["FRAMING"]);
  assert.deepEqual(held("FOAM", all(["FOAM_CUTTING", "FOAM"]), "BEDFRAME"), ["FOAM_CUTTING"]);
  assert.deepEqual(held("FOAM", all(["WEBBING", "FOAM"]), "BEDFRAME"), []);
  assert.deepEqual(held("UPHOLSTERY", all(["FOAM", "WEBBING", "UPHOLSTERY"]), "BEDFRAME"), ["FOAM", "WEBBING"]);
  assert.deepEqual(held("UPHOLSTERY", all(["UPHOLSTERY"]), "BEDFRAME"), []);
  assert.deepEqual(held("PACKING", all(["UPHOLSTERY", "PACKING"]), "BEDFRAME"), []);
});

test("bedframe divan: Upholstery waits for its own Webbing, never for the headboard", () => {
  const DIVAN = [
    ["FAB_SEW", 1, "fabric"], ["WOOD_CUT", 2, "frame"], ["FRAMING", 3, "frame"], ["WEBBING", 4, "frame"], ["UPHOLSTERY", 5, ""],
  ];
  const headboard = card("hb-foam", "FOAM", 2, "WAITING", "foam", "HB", "HEADBOARD");
  const run = (open) => held("UPHOLSTERY", [...line(DIVAN, "DIVAN", open), headboard], "BEDFRAME");
  assert.deepEqual(run(["WEBBING", "UPHOLSTERY"]), ["WEBBING"]);
  assert.deepEqual(run(["UPHOLSTERY"]), []);
});

test("accessory: unchanged, although its BOM root is a SOFA_* wipType", () => {
  const open = ["FRAMING", "WEBBING", "FOAM_CUTTING", "FOAM", "UPHOLSTERY"];
  const cards = line(SOFA_LINE, "SOFA_CUSHION", open);
  for (const dept of open) assert.deepEqual(held(dept, cards, "ACCESSORY"), [], dept);
  assert.deepEqual(held("FRAMING", line(SOFA_LINE, "SOFA_CUSHION", ["WOOD_CUT", "FRAMING"]), "ACCESSORY"), ["WOOD_CUT"]);
});

test("the server gate passes the order's own category to the rule and the write guard", async () => {
  const run = async (itemCategory, open) => {
    const cards = line(SOFA_LINE, "SOFA_CUSHION", open).filter((c) => c.id !== "FAB_SEW");
    const db = { prepare: (sql) => ({ bind: () => ({
      first: async () => { assert.match(sql, /FROM production_orders/); return { itemCategory }; },
      all: async () => ({ results: cards }),
    }) }) };
    const c = { get: () => undefined, json: (body, status) => ({ body, status }) };
    return gateJobCardSequence(db, c, {
      productionOrderId: "po", cards: [cards.find((x) => x.id === "FOAM")], body: null,
      actor: { kind: "WORKER", id: "w", name: null },
    });
  };
  const refused = await run("SOFA", ["WEBBING", "FOAM"]);
  assert.equal(refused.response.status, 409);
  assert.deepEqual(refused.response.body.blockedBy.map((b) => b.departmentCode), ["WEBBING"]);
  const free = await run("SOFA", ["FOAM"]);
  assert.equal(free.response, null);
  assert.deepEqual(free.guardIds.sort(), ["FOAM_CUTTING", "FRAMING", "WEBBING", "WOOD_CUT"]);
  assert.equal((await run("ACCESSORY", ["WEBBING", "FOAM"])).response, null);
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
