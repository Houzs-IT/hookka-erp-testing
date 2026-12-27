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
  fabCutFinder,
  enforcedSequenceBlockers,
  SEQUENCE_LOCK_NOT_ENFORCED_UPSTREAM,
  SEQUENCE_UNLOCK_ROLES,
} from "../src/api/lib/sequence-lock-scope.ts";
import { directUpstreamInBranch } from "../src/api/lib/branch-upstream.ts";
import { gateJobCardSequence, rowToMinimalJobCard } from "../src/api/routes/production-orders/_helpers.ts";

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

// Owner 2026-12-23: 「全套系统的WIP 都根据BOM 来lock」, only Fibre holds nothing.
test("every department is enforced on every product, except Fibre", () => {
  assert.deepEqual([...SEQUENCE_LOCK_NOT_ENFORCED_UPSTREAM], ["FIBRE"]);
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

test("a convergence step is held when an enforced branch terminal is open", () => {
  const cards = [
    card("s", "FAB_SEW", 1, "WAITING", "F"),
    card("wb", "WEBBING", 2, "WAITING", "W"),
    card("u", "UPHOLSTERY", 3, "WAITING", ""),
  ];
  assert.deepEqual(depts(enforcedSequenceBlockers(cards[2], cards)), ["FAB_SEW", "WEBBING"]);
});

// Owner 2026-12-18: lock bedframe Framing too. Bedframe BOM (DIVAN, HEADBOARD):
// WOOD_CUT -> FRAMING -> WEBBING.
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

// The sofa BOM as bom-wip-breakdown.ts stamps it; `open` = the cards not done.
const SOFA_LINE = [
  ["FAB_SEW", 1, "fabric"], ["WOOD_CUT", 2, "foam"], ["FRAMING", 3, "foam"], ["WEBBING", 4, "foam"],
  ["FOAM_CUTTING", 5, "foam"], ["FOAM", 6, "foam"], ["UPHOLSTERY", 8, ""], ["PACKING", 9, ""],
];
const line = (steps, wipType, open) =>
  steps.map(([d, seq, branch]) => card(d, d, seq, open.includes(d) ? "WAITING" : "COMPLETED", branch, "K", wipType));
const held = (dept, cards) =>
  depts(enforcedSequenceBlockers(cards.find((c) => c.id === dept), cards));

test("sofa: Webbing waits for Framing", () => {
  for (const wipType of ["SOFA_BASE", "SOFA_CUSHION", "SOFA_ARMREST", "SOFA_HEADREST"]) {
    assert.deepEqual(held("WEBBING", line(SOFA_LINE, wipType, ["FRAMING", "WEBBING"])), ["FRAMING"], wipType);
    assert.deepEqual(held("WEBBING", line(SOFA_LINE, wipType, ["WEBBING"])), [], wipType);
  }
});

test("sofa: Foam Bonding waits for Webbing AND Foam Cutting", () => {
  const foam = (...open) => held("FOAM", line(SOFA_LINE, "SOFA_BASE", [...open, "FOAM"]));
  assert.deepEqual(foam("WEBBING", "FOAM_CUTTING"), ["FOAM_CUTTING", "WEBBING"]);
  assert.deepEqual(foam("WEBBING"), ["WEBBING"]);
  assert.deepEqual(foam("FOAM_CUTTING"), ["FOAM_CUTTING"]);
  assert.deepEqual(foam(), []);
});

test("sofa: Foam Cutting is never held, even with the whole frame line open", () => {
  const cards = line(SOFA_LINE, "SOFA_BASE", SOFA_LINE.map(([d]) => d));
  assert.deepEqual(held("FOAM_CUTTING", cards), []);
});

test("sofa: Upholstery waits for Foam Bonding; Packing waits for Upholstery", () => {
  assert.deepEqual(held("UPHOLSTERY", line(SOFA_LINE, "SOFA_BASE", ["FOAM", "UPHOLSTERY"])), ["FOAM"]);
  assert.deepEqual(held("PACKING", line(SOFA_LINE, "SOFA_BASE", ["UPHOLSTERY", "PACKING"])), ["UPHOLSTERY"]);
});

// BUG-2026-12-23-849: every back cushion has a FIBRE card between Foam Bonding and
// Upholstery. Nothing waits for Fibre, and it used to hide the whole branch.
test("sofa back cushion: Upholstery waits for every earlier step except Fibre", () => {
  const CUSHION = [...SOFA_LINE.slice(0, 6), ["FIBRE", 7, "foam"], ...SOFA_LINE.slice(6)];
  const uph = (...open) => held("UPHOLSTERY", line(CUSHION, "SOFA_CUSHION", [...open, "UPHOLSTERY"]));
  assert.deepEqual(uph("FOAM", "FIBRE"), ["FOAM"]);
  assert.deepEqual(uph("WEBBING", "FOAM", "FIBRE"), ["FOAM", "WEBBING"]);
  for (const d of ["FAB_SEW", "WOOD_CUT", "FRAMING", "WEBBING", "FOAM_CUTTING", "FOAM"]) {
    assert.deepEqual(uph(d), [d], `${d} alone still open holds Upholstery`);
  }
  assert.deepEqual(uph("FAB_SEW", "FOAM", "FIBRE"), ["FAB_SEW", "FOAM"]);
  assert.deepEqual(uph("FOAM"), ["FOAM"], "Fibre done early does not free it");
  assert.deepEqual(uph("FIBRE"), [], "Fibre itself never holds it");
  assert.deepEqual(held("FIBRE", line(CUSHION, "SOFA_CUSHION", ["FOAM", "FIBRE"])), ["FOAM"]);
  assert.deepEqual(held("FIBRE", line(CUSHION, "SOFA_CUSHION", ["FIBRE"])), []);
});

test("bedframe headboard: the whole line is held, Packing too", () => {
  // Headboard: FAB_SEW -> FOAM_CUTTING -> FOAM beside WOOD_CUT -> FRAMING -> WEBBING.
  const HEADBOARD = [
    ["FAB_SEW", 1, "foam"], ["FOAM_CUTTING", 2, "foam"], ["FOAM", 3, "foam"], ["WOOD_CUT", 5, "frame"],
    ["FRAMING", 6, "frame"], ["WEBBING", 7, "frame"], ["UPHOLSTERY", 8, ""], ["PACKING", 9, ""],
  ];
  const all = (open) => line(HEADBOARD, "HEADBOARD", open);
  assert.deepEqual(held("WEBBING", all(["FRAMING", "WEBBING"])), ["FRAMING"]);
  assert.deepEqual(held("FOAM", all(["FOAM_CUTTING", "FOAM"])), ["FOAM_CUTTING"]);
  assert.deepEqual(held("FOAM", all(["WEBBING", "FOAM"])), []);
  assert.deepEqual(held("UPHOLSTERY", all(["FOAM", "WEBBING", "UPHOLSTERY"])), ["FOAM", "WEBBING"]);
  assert.deepEqual(held("UPHOLSTERY", all(["UPHOLSTERY"])), []);
  assert.deepEqual(held("PACKING", all(["UPHOLSTERY", "PACKING"])), ["UPHOLSTERY"]);
});

// Owner 2026-12-23: a divan frame fits any order, so Upholstery takes a finished one.
const DIVAN = [
  ["FAB_SEW", 1, "fabric"], ["WOOD_CUT", 2, "frame"], ["FRAMING", 3, "frame"], ["WEBBING", 4, "frame"],
  ["UPHOLSTERY", 5, ""], ["PACKING", 6, ""],
];
test("divan: Upholstery and Packing never wait for the frame, only for Fab Sew / Upholstery", () => {
  const headboard = card("hb-foam", "FOAM", 2, "WAITING", "foam", "HB", "HEADBOARD");
  const run = (dept, ...open) => held(dept, [...line(DIVAN, "DIVAN", [...open, dept]), headboard]);
  assert.deepEqual(run("UPHOLSTERY", "WEBBING"), []);
  assert.deepEqual(run("UPHOLSTERY", "WOOD_CUT", "FRAMING", "WEBBING"), []);
  assert.deepEqual(run("UPHOLSTERY", "FAB_SEW", "WEBBING"), ["FAB_SEW"]);
  assert.deepEqual(run("PACKING", "WEBBING"), []);
  assert.deepEqual(run("PACKING", "WEBBING", "UPHOLSTERY"), ["UPHOLSTERY"]);
  assert.deepEqual(run("WEBBING", "FRAMING"), ["FRAMING"], "the frame keeps its own order");
  assert.deepEqual(held("UPHOLSTERY", line(DIVAN, "HEADBOARD", ["WEBBING", "UPHOLSTERY"])), ["WEBBING"]);
});

test("divan: the server gate lets Upholstery through and its write guard skips the frame", async () => {
  const cards = line(DIVAN, "DIVAN", ["WEBBING", "UPHOLSTERY"]);
  const db = { prepare: () => ({ bind: () => ({ first: async () => null, all: async () => ({ results: cards }) }) }) };
  const c = { get: () => undefined, json: (body, status) => ({ body, status }) };
  const { wipType: _drop, ...uph } = cards.find((x) => x.id === "UPHOLSTERY");
  const res = await gateJobCardSequence(db, c, {
    productionOrderId: "po", cards: [uph], body: null, actor: { kind: "WORKER", id: "w", name: null },
  });
  assert.equal(res.response, null);
  assert.deepEqual(res.guardIds, ["FAB_SEW"]);
});

test("the Upholstery sheet gets the divan tag, so its padlock agrees with the server", () => {
  const rows = line(DIVAN, "DIVAN", ["WEBBING", "UPHOLSTERY"]);
  const sent = rows.map((r) =>
    rowToMinimalJobCard(r, new Map(), null, null, null, null, null, null, null, "UPHOLSTERY"),
  );
  assert.ok(sent.every((c) => c.wipType === "DIVAN"));
  assert.deepEqual(held("UPHOLSTERY", sent), []);
});

// Sandback has no chain of its own when its cards were numbered, so Foam came
// before Framing. The BOM puts foam on the webbed frame.
test("sandback: Framing never waits for foam, Foam Bonding waits for Webbing", () => {
  const SANDBACK = [
    ["FAB_SEW", 1, "fabric"], ["WOOD_CUT", 2, "foam"], ["FOAM_CUTTING", 3, "foam"], ["FOAM", 4, "foam"],
    ["FRAMING", 5, "foam"], ["WEBBING", 6, "foam"], ["UPHOLSTERY", 7, ""],
  ];
  const all = (...open) => line(SANDBACK, "SANDBACK", open);
  assert.deepEqual(held("FRAMING", all("FOAM_CUTTING", "FOAM", "FRAMING")), []);
  assert.deepEqual(held("FRAMING", all("WOOD_CUT", "FRAMING")), ["WOOD_CUT"]);
  assert.deepEqual(held("FOAM", all("FOAM_CUTTING", "FOAM", "WEBBING")), ["FOAM_CUTTING", "WEBBING"]);
  assert.deepEqual(held("UPHOLSTERY", all("FOAM", "UPHOLSTERY")), ["FOAM"]);
  const cards = all("FOAM", "WEBBING");
  assert.deepEqual(
    directUpstreamInBranch(cards.find((c) => c.id === "FRAMING"), cards).map((c) => c.id),
    ["WOOD_CUT"],
    "the stock side reads the same order",
  );
});

test("pillow: Fibre waits for Fab Sew, Upholstery does not wait for Fibre", () => {
  const PILLOW = [["FAB_SEW", 1, "p"], ["FIBRE", 2, ""], ["UPHOLSTERY", 3, ""]];
  assert.deepEqual(held("FIBRE", line(PILLOW, "SOFA_CUSHION", ["FAB_SEW", "FIBRE"])), ["FAB_SEW"]);
  assert.deepEqual(held("UPHOLSTERY", line(PILLOW, "SOFA_CUSHION", ["FIBRE", "UPHOLSTERY"])), []);
});

test("the server gate gives the same rule to the check and the write guard", async () => {
  const run = async (open) => {
    const cards = line(SOFA_LINE, "SOFA_CUSHION", open).filter((c) => c.id !== "FAB_SEW");
    const db = { prepare: () => ({ bind: () => ({ first: async () => null, all: async () => ({ results: cards }) }) }) };
    const c = { get: () => undefined, json: (body, status) => ({ body, status }) };
    return gateJobCardSequence(db, c, {
      productionOrderId: "po", cards: [cards.find((x) => x.id === "FOAM")], body: null,
      actor: { kind: "WORKER", id: "w", name: null },
    });
  };
  const refused = await run(["WEBBING", "FOAM"]);
  assert.equal(refused.response.status, 409);
  assert.deepEqual(refused.response.body.blockedBy.map((b) => b.departmentCode), ["WEBBING"]);
  const free = await run(["FOAM"]);
  assert.equal(free.response, null);
  assert.deepEqual(free.guardIds.sort(), ["FOAM_CUTTING", "FRAMING", "WEBBING", "WOOD_CUT"]);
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
  assert.match(page, /const coveringFabCut = fabCutFinder\(mergedFc\);\s+for \(const o of filteredOrders\)/);
  assert.match(page, /coveringFabCut\(o as unknown as Parameters<typeof coveringFabCut>\[0\]\)/);
});

// ---------------------------------------------------------------------------
// A whole Fab Sew sheet at once: the finder answers like the rule written out,
// and does not read every cut card again for every order (BUG-2026-12-27-192034).
// ---------------------------------------------------------------------------
const writtenOut = (order, candidates) => {
  const docs = [order.companySOId, order.salesOrderId, order.companyCOId, order.consignmentOrderId].filter(Boolean);
  const base = order.baseModel || order.productCode.split("-")[0];
  return candidates.filter((fc) => {
    const [scope, fcBase, fcFabric, last] = fc.wipKey.split("::");
    if (last !== "FAB_CUT" || fc.departmentCode !== "FAB_CUT") return false;
    if (scope === order.id) return true;
    return docs.includes(scope) && fcFabric === order.fabricCode && (fcBase === base || fcBase.startsWith(order.productCode));
  });
};

test("fabCutFinder gives every order of a sheet the same cards as the written-out rule", () => {
  const orders = [], cards = [];
  for (let i = 0; i < 300; i++) {
    const so = `SO-${i % 90}`, model = ["5530", "5562", "1013"][i % 3], fabric = `F${i % 4}`;
    const productCode = `${model}-${i % 5}A`;
    orders.push({ id: `po-${i}`, companySOId: so, salesOrderId: `so-${i % 90}`, companyCOId: i % 7 ? null : `CO-${i}`, productCode, fabricCode: fabric });
    const scope = [so, `po-${i}`, `so-${i % 90}`, `CO-${i}`][i % 4];
    cards.push({ id: `fc-${i}`, departmentCode: "FAB_CUT", status: "WAITING", sequence: 0,
      wipKey: `${scope}::${i % 6 ? model : `${productCode}+x`}::${fabric}::FAB_CUT` });
    cards.push({ id: `own-${i}`, departmentCode: "FAB_CUT", status: "WAITING", sequence: 0, wipKey: `${so}::${model}::${fabric}` });
  }
  const find = fabCutFinder(cards);
  let some = 0;
  for (const o of orders) {
    const want = writtenOut(o, cards).map((c) => c.id);
    some += want.length;
    assert.deepEqual(find(o).map((c) => c.id), want, o.id);
  }
  assert.ok(some > 100, "the sheet has covered orders");
});

test("a sheet of orders reads each cut card's key once, not once per order", () => {
  let reads = 0;
  const cards = Array.from({ length: 500 }, (_, i) => ({ id: `fc-${i}`, departmentCode: "FAB_CUT", status: "WAITING", sequence: 0,
    get wipKey() { reads++; return `SO-${i}::5530::F::FAB_CUT`; } }));
  const find = fabCutFinder(cards);
  for (let i = 0; i < 500; i++) assert.equal(find({ id: `po-${i}`, companySOId: `SO-${i}`, productCode: "5530-1A", fabricCode: "F" }).length, 1);
  assert.ok(reads <= 1000, `${reads} reads`);
});
