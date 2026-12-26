// A refused scan names WHICH piece is not done yet, not only the department
// (owner 2026-12-26: 「可以显示是什么code 没有scan？ wip 不懂是arm base 还是什么」).
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { describeBlocker, namedBlockers, nameBlockers } = await import("../src/api/lib/blocker-parts.ts");
const { blockedParts, blockerMessage } = await import("../src/api/lib/sequence-lock.ts");
const { asSequenceLockRefusal } = await import("../src/lib/sequence-unlock.ts");

// Keys and labels as the BOM writes them.
const key = (product, type, raw) => `${product}::0::${type}::${raw}`;
const SOFA = "5530-1A(RHF)";
const BED = "1003-(K)";

test("every kind of part gets the name on its sticker, and its code without the department", () => {
  const cases = [
    [SOFA, "SOFA_ARMREST", "{MODEL} -Left Arm (Webbing)", "5530 -Left Arm (Webbing)", "Left Arm", "5530 -Left Arm"],
    [SOFA, "SOFA_ARMREST", "{MODEL} -Right Arm {FABRIC}", "5530 -Right Arm KN390-1", "Right Arm", "5530 -Right Arm KN390-1"],
    [SOFA, "SOFA_BASE", "{PRODUCT_CODE} -Base {SEAT_SIZE} (Frame)", '5530-1A(RHF) -Base 28 (Frame)', "Base", "5530-1A(RHF) -Base 28"],
    [SOFA, "SOFA_CUSHION", "{MODEL} -Back Cushion {SEAT_SIZE}", "5530 -Back Cushion 28 Foam", "Back Cushion", "5530 -Back Cushion 28"],
    [SOFA, "SOFA_BASE", "{PRODUCT_CODE} {SEAT_SIZE}", "5530-1A(RHF) 28", "Base", "5530-1A(RHF) 28"],
    [BED, "DIVAN", "{DIVAN_HEIGHT} Divan- {SIZE}", '8" Divan- 6FT Foam', "Divan", '8" Divan- 6FT'],
    [BED, "HEADBOARD", "{PRODUCT_CODE} -HB {TOTAL_HEIGHT}", '1003-(K) -HB 24" (WC)', "Headboard", '1003-(K) -HB 24"'],
    ["5543-LONG PILLOW", "SOFA_CUSHION", "5543-LONG PILLOW {FABRIC} (FS)", "5543-LONG PILLOW KN390-1 (FS)", "5543-LONG PILLOW", "5543-LONG PILLOW KN390-1"],
    ["SQUARE PILLOW", "SOFA_CUSHION", "SQUARE PILLOW {FABRIC} (FOAM)", "SQUARE PILLOW COVE-01 (Foam)", "SQUARE PILLOW", "SQUARE PILLOW COVE-01"],
  ];
  for (const [productCode, type, raw, wipLabel, part, code] of cases) {
    assert.deepEqual(describeBlocker({ wipKey: key(productCode, type, raw), wipLabel, productCode }), { part, code }, wipLabel);
  }
  // The merged Fab Cut card cuts every part of a set: a code, no single part.
  assert.deepEqual(describeBlocker({ wipKey: "po-1::5530::KN390-1::FAB_CUT", wipLabel: "5530 | KN390-1 | (FC)", productCode: SOFA }), { code: "5530 | KN390-1" });
  assert.deepEqual(describeBlocker({}), {});
});

const card = (id, raw, wipLabel, more = {}) => ({ id, wipKey: key(SOFA, "SOFA_ARMREST", raw), wipLabel, productCode: SOFA, orderId: "po-1", orderNo: "SO-1-01", ...more });
const step = (id, departmentCode) => ({ id, departmentCode, status: "WAITING" });
const CARDS = [
  card("w", "{MODEL} -Left Arm", "5530 -Left Arm (Webbing)"),
  card("f", "{MODEL} -Left Arm", "5530 -Left Arm (Foam)"),
  card("s", "{MODEL} -Left Arm", "5530 -Left Arm KN390-1"),
  card("c", "{MODEL} -Back Cushion", "5530 -Back Cushion 28 Fibre", { wipKey: key(SOFA, "SOFA_CUSHION", "{MODEL} -Back Cushion {SEAT_SIZE}") }),
  { id: "x", wipKey: "po-1::5530::KN390-1::FAB_CUT", wipLabel: "5530 | KN390-1 | (FC)", productCode: "5530-2A(LHF)", orderId: "po-0", orderNo: "SO-1-00" },
];
const cardOf = (id) => CARDS.find((c) => c.id === id);

test("the steps of one piece stand together under one code; a step of another order says so", () => {
  const named = namedBlockers([step("w", "WEBBING"), step("f", "FOAM"), step("s", "FAB_SEW"), step("c", "FIBRE"), step("x", "FAB_CUT")], cardOf, "po-1");
  assert.deepEqual(blockedParts(named).map((p) => [p.part, p.code, p.orderNo, p.steps.map((s) => s.departmentCode)]), [
    ["Left Arm", "5530 -Left Arm", "SO-1-01", ["WEBBING", "FOAM", "FAB_SEW"]],
    ["Back Cushion", "5530 -Back Cushion 28", "SO-1-01", ["FIBRE"]],
    ["", "5530 | KN390-1", "SO-1-00", ["FAB_CUT"]],
  ]);
  assert.equal(
    blockerMessage(named),
    "These must be completed first: Left Arm (Webbing, Foam Bonding, Fabric Sewing), Back Cushion (Fibre), Fabric Cutting on SO-1-00.",
  );
  assert.equal(blockerMessage(named.slice(0, 1)), "Left Arm (Webbing) must be completed first.");
});

test("without names (an old answer, a failed read) the departments still stand in one list", async () => {
  const plain = [step("w", "WEBBING"), step("gone", "FOAM")];
  assert.deepEqual(blockedParts(plain).map((p) => p.steps.length), [2]);
  assert.equal(blockerMessage(plain), "These must be completed first: Webbing, Foam Bonding.");
  assert.deepEqual(namedBlockers(plain, () => undefined, "po-1"), plain);
  assert.deepEqual(await nameBlockers({ prepare: () => { throw new Error("down"); } }, plain, "po-1"), plain);
  assert.deepEqual(await nameBlockers(null, [], "po-1"), []);
});

test("the names reach the screens, and a refusal without them still reads", async () => {
  const db = {
    prepare: () => ({ bind: (...ids) => ({ all: async () => ({
      results: CARDS.filter((c) => ids.includes(c.id)).map(({ orderId, orderNo, ...c }) => ({ ...c, productionOrderId: orderId, poNo: orderNo })),
    }) }) }),
  };
  const blockedBy = await nameBlockers(db, [step("w", "WEBBING"), step("x", "FAB_CUT")], "po-1");
  const seen = asSequenceLockRefusal({ code: "UPSTREAM_INCOMPLETE", blockedBy });
  assert.deepEqual(seen.blockedBy.map((b) => [b.part, b.code, b.orderNo]), [["Left Arm", "5530 -Left Arm", "SO-1-01"], [undefined, "5530 | KN390-1", "SO-1-00"]]);
  const old = asSequenceLockRefusal({ code: "UPSTREAM_INCOMPLETE", blockedBy: [step("w", "WEBBING"), { id: "z", part: 7 }] });
  assert.deepEqual(old.blockedBy, [step("w", "WEBBING")]);
});
