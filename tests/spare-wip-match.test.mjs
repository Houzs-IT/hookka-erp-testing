// Which spare fits which order: the owner's rulings of 2026-12-23, one by one.
import test from "node:test";
import assert from "node:assert/strict";
import {
  cardsCoveredBy, namedBackModel, normalizeSpecial, partFromWipKey, spareFits, spareTotalHeights, specialTokens,
} from "../src/api/lib/spare-wip.ts";

const spare = (o) => ({
  category: "SOFA", model: "5531", productCode: `${o.model ?? "5531"}-2A(LHF)`, productSpecific: false,
  wipType: "SOFA_CUSHION", partName: "Back Cushion", deptCode: "FRAMING", sizeCode: "28", sizeLabel: "28", anySize: false,
  special: "", fabricCode: "", divanHeightInches: null, totalHeightInches: null, autoMatch: true, wipCode: "x", ...o,
});
const order = (o) => ({
  category: "SOFA", model: "5531", productCode: `${o.model ?? "5531"}-2A(LHF)`, wipType: "SOFA_CUSHION", partName: "Back Cushion",
  deptCode: "FRAMING", sizeCode: "28", sizeLabel: "28", specialOrder: "", fabricCode: "BF-1", divanHeightInches: null, totalHeightInches: null, ...o,
});
const fits = (s, o) => spareFits(spare(s), order(o)) !== null;
const yes = (s, o, why) => assert.equal(fits(s, o), true, why);
const no = (s, o, why) => assert.equal(fits(s, o), false, why);

test("back cushions: 5530/5531 share, 5562/5563/5540 share, the groups do not mix", () => {
  yes({ model: "5530" }, { model: "5531" });
  yes({ model: "5562" }, { model: "5540" });
  yes({ model: "5540" }, { model: "5563" });
  no({ model: "5531" }, { model: "5562" });
  no({ model: "5535" }, { model: "5531" });
  assert.equal(spareFits(spare({ model: "5530" }), order({})).sameModel, false);
  assert.equal(spareFits(spare({}), order({})).sameModel, true);
});

test("arms are never shared between models; a cut arm fits either side, a framed one does not", () => {
  const arm = { wipType: "SOFA_ARMREST", partName: "Left Arm", anySize: true, sizeCode: "" };
  yes(arm, { wipType: "SOFA_ARMREST", partName: "Left Arm", sizeCode: "24" });
  no({ ...arm, model: "5530" }, { wipType: "SOFA_ARMREST", partName: "Left Arm" });
  yes({ ...arm, deptCode: "WOOD_CUT" }, { wipType: "SOFA_ARMREST", partName: "Right Arm", deptCode: "WOOD_CUT" });
  no({ ...arm, deptCode: "WOOD_CUT", model: "5530" }, { wipType: "SOFA_ARMREST", partName: "Right Arm", deptCode: "WOOD_CUT" });
  no(arm, { wipType: "SOFA_ARMREST", partName: "Right Arm" }, "Framing");
});

test("size: Wood Cut only cuts strips, so no sofa part has a size there; every later department has one", () => {
  no({ sizeCode: "24" }, {});
  yes({ sizeCode: "", anySize: true, deptCode: "WOOD_CUT" }, { sizeCode: "30", deptCode: "WOOD_CUT" });
  yes({ sizeCode: "24", deptCode: "WOOD_CUT" }, { sizeCode: "30", deptCode: "WOOD_CUT" });
  no({ deptCode: "WOOD_CUT" }, { deptCode: "FRAMING" }, "a cut frame is not a finished frame");
});

const base = (model, mod, dept, more = {}) => ({ model, productCode: `${model}-${mod}`, wipType: "SOFA_BASE", partName: "Base", productSpecific: true, deptCode: dept, ...more });
test("bases: 5530/5531 share module for module; 5562/5563/5540 do not", () => {
  yes(base("5530", "1NA", "WEBBING"), base("5531", "1NA", "WEBBING"));
  no(base("5530", "1NA", "WEBBING"), base("5531", "2NA", "WEBBING"));
  no(base("5562", "1NA", "WEBBING"), base("5563", "1NA", "WEBBING"));
  yes(base("5530", "1NA", "WOOD_CUT", { sizeCode: "24" }), base("5531", "1NA", "WOOD_CUT"), "no size at Wood Cut (owner 2026-12-26)");
  no(base("5530", "1NA", "FRAMING", { sizeCode: "24" }), base("5531", "1NA", "FRAMING"));
});
test("bases at Wood Cut: any module can be mirrored and 1A is 2A; after it the side and the module matter", () => {
  yes(base("5531", "1A(LHF)", "WOOD_CUT"), base("5531", "1A(RHF)", "WOOD_CUT"));
  yes(base("5530", "2A(RHF)", "WOOD_CUT"), base("5531", "2A(LHF)", "WOOD_CUT"));
  no(base("5531", "1A(LHF)", "FRAMING"), base("5531", "1A(RHF)", "FRAMING"));
  yes(base("5569", "1A(LHF)", "WOOD_CUT"), base("5569", "2A(RHF)", "WOOD_CUT"), "his count lists 1A/2A as one piece");
  yes(base("5536", "L(LHF)", "WOOD_CUT", { sizeCode: "", anySize: true }), base("5536", "L(RHF)", "WOOD_CUT", { sizeCode: "32" }));
  yes(base("5539", "1B(RHF)", "WOOD_CUT"), base("5539", "1B(LHF)", "WOOD_CUT"));
  no(base("5536", "L(LHF)", "FRAMING"), base("5536", "L(RHF)", "FRAMING"));
  no(base("5569", "1A(LHF)", "FRAMING"), base("5569", "2A(LHF)", "FRAMING"));
  for (const other of ["1NA", "2NA", "1B(LHF)", "L(LHF)", "CNR"]) {
    no(base("5569", "1A(LHF)", "WOOD_CUT"), base("5569", other, "WOOD_CUT"), `1A is not ${other}`);
  }
  no(base("5536", "L(LHF)", "WOOD_CUT"), base("5539", "L(LHF)", "WOOD_CUT"), "another model's strips");
});
test("a sofa without a seat size: DEFAULT and blank are the same size, a real size is not", () => {
  for (const a of ["", "DEFAULT"]) {
    for (const b of ["", "DEFAULT"]) yes(base("8212", "CURVE", "FOAM", { sizeCode: a }), base("8212", "CURVE", "FOAM", { sizeCode: b }));
    no(base("8212", "CURVE", "FOAM", { sizeCode: a }), base("8212", "CURVE", "FOAM", { sizeCode: "28" }));
    no(base("8212", "CURVE", "FOAM", { sizeCode: "28" }), base("8212", "CURVE", "FOAM", { sizeCode: a }));
  }
});

const bedPart = (wipType, model, size, label, more = {}) => ({
  category: "BEDFRAME", model, productCode: `${model}-(${size})`, wipType, partName: wipType === "DIVAN" ? "Divan" : "HB",
  sizeCode: size, sizeLabel: label, divanHeightInches: 8, totalHeightInches: 54, deptCode: "WOOD_CUT", ...more,
});
const hb = (...a) => bedPart("HEADBOARD", ...a);
const dv = (...a) => bedPart("DIVAN", ...a);
test("headboards: shared as cut wood at the same total height, not after", () => {
  yes(hb("1003", "K", "6FT"), hb("1007", "K", "6FT"));
  no(hb("1003", "K", "6FT", { totalHeightInches: 50 }), hb("1003", "K", "6FT"));
  yes(hb("1003", "S", "3FT"), hb("1007", "SS", "3.5FT"), "3FT and 3.5FT are the same boards");
  no(hb("1003", "K", "6FT"), hb("1003", "Q", "5FT"));
  for (const deptCode of ["FRAMING", "WEBBING"]) {
    no(hb("1003", "K", "6FT", { deptCode }), hb("1007", "K", "6FT", { deptCode }));
    no(hb("1003", "S", "3FT", { deptCode }), hb("1003", "SS", "3.5FT", { deptCode }));
    yes(hb("1003", "K", "6FT", { deptCode }), hb("1003", "K", "6FT", { deptCode }));
  }
});
test("divans: same size and height, any model; 2008 and 2009 share with nobody", () => {
  yes(dv("1003", "K", "6FT", { deptCode: "WEBBING" }), dv("1007", "K", "6FT", { deptCode: "WEBBING" }));
  no(dv("1003", "K", "6FT", { divanHeightInches: 10 }), dv("1003", "K", "6FT"));
  for (const part of [hb, dv]) {
    no(part("2008", "K", "6FT"), part("2009", "K", "6FT"));
    no(part("1003", "K", "6FT"), part("2008", "K", "6FT"));
    no(part("2009", "K", "6FT"), part("1003", "K", "6FT"));
    yes(part("2008", "K", "6FT"), part("2008", "K", "6FT"));
  }
});

test("(A) models are their own models: 2008/2009 families share nothing, the rest follow the general rule", () => {
  for (const [a, b] of [["2008", "2008(A)"], ["2009", "2009(A)"], ["2008(A)", "2009(A)"], ["2008(A)", "2006(A)"]]) {
    no(hb(a, "K", "6FT"), hb(b, "K", "6FT"), `${a} headboard for ${b}`);
    no(dv(a, "K", "6FT"), dv(b, "K", "6FT"), `${a} divan for ${b}`);
  }
  yes(hb("2008(A)", "K", "6FT"), hb("2008(A)", "K", "6FT"));
  yes(dv("1003", "K", "6FT"), dv("1003(A)", "K", "6FT"), "a divan's code names no model");
  yes(hb("1003", "K", "6FT"), hb("1003(A)", "K", "6FT"), "cut wood, same height");
  no(hb("1003", "K", "6FT", { deptCode: "FRAMING" }), hb("1003(A)", "K", "6FT", { deptCode: "FRAMING" }));
});
test("headboard heights: every whole inch 14 to 32, plus the configured ones", () => {
  const h = spareTotalHeights([18, 28, 26.5, 40]);
  assert.deepEqual([h[0], h.at(-1), h.length], [14, 40, 21]);
  assert.ok(h.includes(16) && h.includes(26.5));
});

test("specials: plain to plain, special to the same special", () => {
  no({}, { specialOrder: 'Extend Down 5"' });
  no({ special: normalizeSpecial('Extend Down 5"') }, {});
  yes({ special: normalizeSpecial('Extend Down 5"; Back Aligned 5"') }, { specialOrder: 'Back Aligned 5", extend  down 5"' });
  yes({}, { specialOrder: "Bottom Fully Cover" });
  no({}, { specialOrder: "OTHER: seat 2 inch higher" }, "text we cannot read blocks the match");
  assert.deepEqual(specialTokens("Bottom Fully Cover; Front Drawer"), ["front drawer"]);
});
test("another model's back: only that model's cushion, and none of the order's own parts", () => {
  for (const specialOrder of ["5568 Backrest", "5568 BACKCUSHION"]) {
    yes({ model: "5568" }, { specialOrder });
    no({}, { specialOrder });
    no(base("5531", "2A(LHF)", "WEBBING"), base("5531", "2A(LHF)", "WEBBING", { specialOrder }));
  }
  assert.equal(namedBackModel("5536 BACKCUSHION"), "5536");
  assert.equal(namedBackModel("Back Aligned 5\""), null);
});

test("fabric pieces need the same fabric; upholstered and unmatched pieces are never used", () => {
  yes({ deptCode: "FIBRE", fabricCode: "BF-1" }, { deptCode: "FIBRE" });
  no({ deptCode: "FIBRE", fabricCode: "BF-2" }, { deptCode: "FIBRE" });
  no({ deptCode: "UPHOLSTERY" }, { deptCode: "UPHOLSTERY" });
  no({ autoMatch: false }, {});
});

test("no ruling: exactly the same product", () => {
  const stool = (code) => ({ model: "5530", productCode: code, wipType: "SOFA_HEADREST", partName: "Main", productSpecific: true });
  yes(stool("5530-HDRST"), stool("5530-HDRST"));
  no(stool("5530-HDRST"), stool("5530-OTHER"));
});

test("backfill follows the branch; Foam Cutting only with a foam-bonded piece", () => {
  const cards = [
    ["FAB_SEW", 1, "fab"], ["WOOD_CUT", 2, "foam"], ["FRAMING", 3, "foam"], ["WEBBING", 4, "foam"], ["FOAM_CUTTING", 5, "foam"], ["FOAM", 6, "foam"], ["UPHOLSTERY", 7, ""],
  ].map(([departmentCode, sequence, branchKey]) => ({ id: departmentCode, departmentCode, sequence, branchKey, wipKey: "k" }));
  const at = (d) => cardsCoveredBy(cards.find((c) => c.id === d), cards).map((c) => c.id).sort();
  assert.deepEqual(at("WEBBING"), ["FRAMING", "WEBBING", "WOOD_CUT"]);
  assert.deepEqual(at("FOAM"), ["FOAM", "FOAM_CUTTING", "FRAMING", "WEBBING", "WOOD_CUT"]);
  assert.deepEqual(at("FOAM_CUTTING"), ["FOAM_CUTTING"]);
  // A sandback was numbered foam first, frame after: same answer.
  const sb = cards.map((c) => ({ ...c, sequence: { FOAM_CUTTING: 2, FOAM: 3, WOOD_CUT: 4, FRAMING: 5, WEBBING: 6 }[c.id] ?? c.sequence }));
  assert.deepEqual(cardsCoveredBy(sb.find((c) => c.id === "FOAM"), sb).map((c) => c.id).sort(), ["FOAM", "FOAM_CUTTING", "FRAMING", "WEBBING", "WOOD_CUT"]);
});

test("the part is read from the card's own key; merged Fab Cut and order cards are not parts", () => {
  assert.deepEqual(partFromWipKey("5531-2A(LHF)::1::SOFA_CUSHION::{MODEL} -Back Cushion {SEAT_SIZE}", "5531"), { wipType: "SOFA_CUSHION", partName: "Back Cushion", productCode: "5531-2A(LHF)" });
  assert.equal(partFromWipKey("SO-2612-001::5531::BF-1::FAB_CUT", "5531"), null);
  assert.equal(partFromWipKey("FG", "5531"), null);
});
