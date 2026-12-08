// ---------------------------------------------------------------------------
// so-fabric-swap.test.mjs — HK-0211. A confirmed SO whose only started job
// card is a non-fabric one (SO-2611-416: Foam done, nothing cut) can still
// swap its fabric; once a card carrying the fabric starts, it can't.
// Card values below are SO-2611-416's real job cards (prod GET, 2026-12-08).
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fabricWorkStarted, swapFabricToken, carriesFabric, wipKeyCollision, fabricSwapOptions } from "../src/api/lib/so-fabric-swap.ts";

const FC = {
  id: "jc-fc-so-SO-2611-416-5531-BROWNIE-02",
  status: "WAITING",
  departmentCode: "FAB_CUT",
  wipKey: "SO-2611-416::5531::BROWNIE-02::FAB_CUT",
  wipCode: "5531-1A(LHF) -Base 24 BROWNIE-02 (FC)",
  wipLabel: "5531-1A(LHF)+2A(RHF) | (24) | BROWNIE-02 | (FC)",
};
const SEW = { id: "jc-sew", status: "WAITING", departmentCode: "FAB_SEW", wipCode: "5531 -Left Arm BROWNIE-02", wipLabel: "5531 -Left Arm BROWNIE-02" };
const FOAM_DONE = { id: "jc-foam", status: "COMPLETED", departmentCode: "FOAM", wipCode: "5531 -Seat Foam 24", wipLabel: "5531 -Seat Foam 24" };

test("a finished non-fabric card does not block the swap (the HK-0211 case)", () => {
  assert.equal(carriesFabric(FOAM_DONE, "BROWNIE-02"), false);
  assert.equal(fabricWorkStarted([FC, SEW, FOAM_DONE], "BROWNIE-02"), null);
});

test("a started fabric card blocks it", () => {
  const cut = { ...FC, status: "IN_PROGRESS" };
  assert.equal(fabricWorkStarted([cut, SEW, FOAM_DONE], "BROWNIE-02"), cut);
  assert.equal(fabricWorkStarted([FC, { ...SEW, status: "COMPLETED" }], "BROWNIE-02")?.id, "jc-sew");
  assert.equal(fabricWorkStarted([{ ...FC, status: "CANCELLED" }], "BROWNIE-02"), null);
});

test("the swap rewrites the fabric token only, in every field the builder writes it to", () => {
  assert.equal(swapFabricToken(FC.wipKey, "BROWNIE-02", "BROWNIE-03"), "SO-2611-416::5531::BROWNIE-03::FAB_CUT");
  assert.equal(swapFabricToken(FC.wipCode, "BROWNIE-02", "BROWNIE-03"), "5531-1A(LHF) -Base 24 BROWNIE-03 (FC)");
  assert.equal(swapFabricToken(FC.wipLabel, "BROWNIE-02", "BROWNIE-03"), "5531-1A(LHF)+2A(RHF) | (24) | BROWNIE-03 | (FC)");
  // never inside a longer code
  assert.equal(swapFabricToken("X BROWNIE-021 Y", "BROWNIE-02", "BROWNIE-03"), "X BROWNIE-021 Y");
  assert.equal(carriesFabric({ wipLabel: "X BROWNIE-021" }, "BROWNIE-02"), false);
});

// Prod GET 2026-12-08, SO-2611-416-01: FAB_SEW and WOOD_CUT share one
// token-free wipKey; the fabric is only in FAB_SEW's wipCode / wipLabel.
const BASE_KEY = "5531-1A(LHF)::0::SOFA_BASE::{PRODUCT_CODE} -Base {SEAT_SIZE}";
const SEW_BASE = { ...SEW, id: "jc-sew-base", wipKey: BASE_KEY };
const WOOD = { id: "jc-wood", status: "WAITING", departmentCode: "WOOD_CUT", wipKey: BASE_KEY, wipCode: "5531-1A(LHF) -Base 24", wipLabel: "5531-1A(LHF) -Base 24" };

test("a token-free wipKey shared with a non-fabric card is not a collision (HK-0211 prod refusal)", () => {
  assert.equal(carriesFabric(SEW_BASE, "BROWNIE-02"), true);
  assert.equal(carriesFabric(WOOD, "BROWNIE-02"), false);
  // before the fix this returned SEW_BASE, and the PATCH said 409 "would need merging"
  assert.equal(wipKeyCollision([FC, SEW_BASE], [WOOD, FOAM_DONE], "BROWNIE-02", "BROWNIE-03"), null);
});

test("a real FAB_CUT collision still refuses", () => {
  const otherLineFc = { ...FC, id: "jc-fc-so-SO-2611-416-5531-BROWNIE-03", wipKey: "SO-2611-416::5531::BROWNIE-03::FAB_CUT" };
  assert.equal(wipKeyCollision([FC, SEW_BASE], [WOOD, otherLineFc], "BROWNIE-02", "BROWNIE-03"), FC);
});

test("PATCH /:id/fabric: every refusal sits before the write batch", () => {
  const src = readFileSync("src/api/routes/sales-orders.ts", "utf8");
  const h = src.slice(src.indexOf('app.patch("/:id/fabric"'), src.indexOf('app.patch("/:id/prices"'));
  const write = h.indexOf("await db.batch(stmts)");
  assert.ok(write > 0);
  for (const guard of [
    'requirePermission(c, "sales-orders", "update")',
    "validateFabricCodes(",
    'so.status !== "CONFIRMED" && so.status !== "IN_PRODUCTION"',
    "pricer.tierOf(from, cat)) !== (await pricer.tierOf(to, cat))",
    "fabricWorkStarted(affected, from)",
    "wipKeyCollision(affected,",
    "do2.status <> 'CANCELLED'",
  ]) {
    const at = h.indexOf(guard);
    assert.ok(at > 0 && at < write, guard);
  }
  assert.doesNotMatch(h, /DELETE FROM/, "in place, never a rebuild");
});

test("Change Fabric options: one per fabric code, first row wins (stale ALTA-02 rows)", () => {
  // prod /api/fabric-tracking, 2026-12-08: ALTA-02 has two raw_materials rows
  const rows = [
    { fabricCode: "AH-1" },
    { fabricCode: "ALTA-02", fabricDescription: "FABRIC" },
    { fabricCode: "ALTA-02", fabricDescription: "BEIGE" },
    { fabricCode: "BROWNIE-03", fabricDescription: "TAN" },
  ];
  assert.deepEqual(fabricSwapOptions(rows), [
    { value: "AH-1", label: "AH-1" },
    { value: "ALTA-02", label: "ALTA-02 - FABRIC" },
    { value: "BROWNIE-03", label: "BROWNIE-03 - TAN" },
  ]);
  const modal = readFileSync("src/components/orders/FabricSwapModal.tsx", "utf8");
  assert.match(modal, /fabricSwapOptions\(data\?\.data/, "the dialog uses the deduped list");
});
