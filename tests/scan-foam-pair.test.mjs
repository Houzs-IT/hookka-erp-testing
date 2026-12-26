// ---------------------------------------------------------------------------
// scan-foam-pair.test.mjs — TEMPORARY pair rule (owner 2026-12-26).
// A Foam Bonding scan on a sofa cushion/armrest completes the chain's
// unfinished Foam Cutting card too (same person cuts and glues in one go;
// only the bonding schedule is printed). kv "scan-rules" is the off switch.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch { /* Node 22.6+ strips types natively */ }

const { foamPairCardsToComplete } = await import("../src/api/lib/scan-foam-pair.ts");

const RULES = { foamPairAutoComplete: true, foamPairWipTypes: ["SOFA_CUSHION", "SOFA_ARMREST"] };
const card = (id, dept, wipKey, status = "WAITING", wipType = "SOFA_CUSHION") =>
  ({ id, departmentCode: dept, wipKey, status, wipType });

const CHAIN = "5562-2A(LHF)::1::SOFA_CUSHION::{MODEL} -Back Cushion {SEAT_SIZE}";
const OTHER = "5562-2A(LHF)::0::SOFA_BASE::{PRODUCT_CODE} -Base {SEAT_SIZE}";

test("bonding scan on a cushion completes the chain's open cutting card", () => {
  const scanned = card("foam", "FOAM", CHAIN);
  const cards = [card("cut", "FOAM_CUTTING", CHAIN), card("cut-other", "FOAM_CUTTING", OTHER), scanned];
  assert.deepEqual(foamPairCardsToComplete(scanned, cards, RULES).map((c) => c.id), ["cut"]);
});

test("armrest is in scope; base is not", () => {
  const arm = card("foam-a", "FOAM", "k1", "WAITING", "SOFA_ARMREST");
  assert.equal(foamPairCardsToComplete(arm, [card("cut-a", "FOAM_CUTTING", "k1")], RULES).length, 1);
  const base = card("foam-b", "FOAM", "k2", "WAITING", "SOFA_BASE");
  assert.equal(foamPairCardsToComplete(base, [card("cut-b", "FOAM_CUTTING", "k2")], RULES).length, 0);
});

test("a finished cutting card is left alone; other departments never match", () => {
  const scanned = card("foam", "FOAM", CHAIN);
  const done = [card("cut", "FOAM_CUTTING", CHAIN, "COMPLETED"), card("web", "WEBBING", CHAIN)];
  assert.equal(foamPairCardsToComplete(scanned, done, RULES).length, 0);
});

test("the rule only fires on a FOAM scan, and the kv switch turns it off", () => {
  const fibre = card("fib", "FIBRE", CHAIN);
  assert.equal(foamPairCardsToComplete(fibre, [card("cut", "FOAM_CUTTING", CHAIN)], RULES).length, 0);
  const scanned = card("foam", "FOAM", CHAIN);
  const off = { ...RULES, foamPairAutoComplete: false };
  assert.equal(foamPairCardsToComplete(scanned, [card("cut", "FOAM_CUTTING", CHAIN)], off).length, 0);
});

test("structural pin: the scan handler runs the pair rule BEFORE the sequence gate", () => {
  const src = readFileSync(new URL("../src/api/routes/production-orders.ts", import.meta.url), "utf8");
  const hook = src.indexOf("foamPairCardsToComplete(scannedJc, pairSibs, rules)");
  const gate = src.indexOf("// ---- Upstream sequence lock (owner 2026-09-06)");
  assert.ok(hook > 0 && gate > 0 && hook < gate, "pair rule must complete cutting before the gate reads it");
  // The completion runs the same cascade as any scan: WIP, labour, materials.
  const block = src.slice(hook, gate);
  for (const must of ["applyWipInventoryChange", "postJobCardLabor", "consumeRmForScannedJc", "recordScanEvents"]) {
    assert.ok(block.includes(must), `pair completion must call ${must}`);
  }
});
