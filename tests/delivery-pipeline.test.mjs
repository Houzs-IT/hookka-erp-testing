// ---------------------------------------------------------------------------
// delivery-pipeline.test.mjs — unit tests for src/lib/delivery-pipeline.ts.
//
// This module is the single source of truth for the Delivery page's
// Planning / Pending Delivery classification. The dashboard's "Pending
// Delivery" card and the Delivery page both import these predicates so
// their numbers agree (they previously drifted: RM 25,218 vs RM 50,793).
//
// Predicates under test:
//   isHbOnlySpecial(specialOrder)        — substring "headboard only" (ci)
//   pickRelevantUphCards(po)             — UPHOLSTERY cards, dropping DIVAN
//                                          for BEDFRAME + HB-only POs
//   poInPlanning(po)                     — PO still in production
//   poReadyForDelivery(po, linkedPOIds)  — production done, not yet on a DO
//   buildLinkedPOIds(deliveryOrders)     — PO ids carried on a live DO
//
// Each predicate's true/false branches are exercised individually.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

let loaderRegistered = false;
try {
  register("tsx/esm", pathToFileURL("./"));
  loaderRegistered = true;
} catch {
  // Native type-stripping handles it on Node 22+.
}

let dp;
try {
  dp = await import(
    pathToFileURL(resolve(process.cwd(), "src/lib/delivery-pipeline.ts")).href
  );
} catch (err) {
  console.warn(
    "[delivery-pipeline.test] Could not import module. " +
      `tsx loader registered: ${loaderRegistered}.`,
  );
  console.warn("[delivery-pipeline.test] Error:", err?.message ?? err);
  throw err;
}

// Factory for a PipelinePO with sensible "in planning" defaults — one
// not-yet-done UPHOLSTERY card, SOFA, no CO link, no special order.
function po(overrides = {}) {
  return {
    id: overrides.id ?? "pord-01",
    status: overrides.status ?? "IN_PROGRESS",
    consignmentOrderId: overrides.consignmentOrderId,
    itemCategory: overrides.itemCategory ?? "SOFA",
    productCode: overrides.productCode,
    productName: overrides.productName,
    specialOrder: overrides.specialOrder,
    // DEV-05 — built for stock (stays true for life), the stock order it was
    // born against, and who owns it now. Ownership has moved exactly when
    // salesOrderId no longer equals stockOriginSoId.
    isStock: overrides.isStock,
    stockOriginSoId: overrides.stockOriginSoId,
    salesOrderId: overrides.salesOrderId,
    jobCards:
      overrides.jobCards ??
      [{ departmentCode: "UPHOLSTERY", status: "IN_PROGRESS" }],
  };
}

// ---------------------------------------------------------------------------
// isHbOnlySpecial — case-insensitive substring "headboard only".
// ---------------------------------------------------------------------------
test("isHbOnlySpecial: exact 'Headboard Only' -> true", () => {
  assert.equal(dp.isHbOnlySpecial("Headboard Only"), true);
});

test("isHbOnlySpecial: case-insensitive — 'HEADBOARD ONLY' -> true", () => {
  assert.equal(dp.isHbOnlySpecial("HEADBOARD ONLY"), true);
});

test("isHbOnlySpecial: matches as a substring inside a longer note", () => {
  assert.equal(dp.isHbOnlySpecial("Customer wants headboard only this time"), true);
});

test("isHbOnlySpecial: unrelated special-order text -> false", () => {
  assert.equal(dp.isHbOnlySpecial("Rush order"), false);
});

test("isHbOnlySpecial: null -> false", () => {
  assert.equal(dp.isHbOnlySpecial(null), false);
});

test("isHbOnlySpecial: undefined -> false", () => {
  assert.equal(dp.isHbOnlySpecial(undefined), false);
});

test("isHbOnlySpecial: empty string -> false", () => {
  assert.equal(dp.isHbOnlySpecial(""), false);
});

// ---------------------------------------------------------------------------
// pickRelevantUphCards — UPHOLSTERY cards only; for BEDFRAME + HB-only POs,
// drop the stranded DIVAN cards.
// ---------------------------------------------------------------------------
test("pickRelevantUphCards: returns only UPHOLSTERY cards, filtering other depts", () => {
  const cards = dp.pickRelevantUphCards(
    po({
      jobCards: [
        { departmentCode: "FAB_CUT", status: "COMPLETED" },
        { departmentCode: "UPHOLSTERY", status: "IN_PROGRESS" },
        { departmentCode: "PACKING", status: "PENDING" },
      ],
    }),
  );
  assert.equal(cards.length, 1);
  assert.equal(cards[0].departmentCode, "UPHOLSTERY");
});

test("pickRelevantUphCards: non-BEDFRAME keeps DIVAN upholstery cards", () => {
  // Drop-DIVAN rule only fires for BEDFRAME + HB-only. A SOFA keeps them.
  const cards = dp.pickRelevantUphCards(
    po({
      itemCategory: "SOFA",
      specialOrder: "Headboard Only",
      jobCards: [
        { departmentCode: "UPHOLSTERY", status: "COMPLETED", wipType: "DIVAN" },
        { departmentCode: "UPHOLSTERY", status: "COMPLETED", wipType: "HEADBOARD" },
      ],
    }),
  );
  assert.equal(cards.length, 2);
});

test("pickRelevantUphCards: BEDFRAME + HB-only drops DIVAN upholstery cards", () => {
  const cards = dp.pickRelevantUphCards(
    po({
      itemCategory: "BEDFRAME",
      specialOrder: "Headboard Only",
      jobCards: [
        { departmentCode: "UPHOLSTERY", status: "COMPLETED", wipType: "DIVAN" },
        { departmentCode: "UPHOLSTERY", status: "COMPLETED", wipType: "HEADBOARD" },
      ],
    }),
  );
  assert.equal(cards.length, 1);
  assert.equal(cards[0].wipType, "HEADBOARD");
});

test("pickRelevantUphCards: BEDFRAME without HB-only keeps DIVAN cards", () => {
  const cards = dp.pickRelevantUphCards(
    po({
      itemCategory: "BEDFRAME",
      specialOrder: undefined,
      jobCards: [
        { departmentCode: "UPHOLSTERY", status: "COMPLETED", wipType: "DIVAN" },
        { departmentCode: "UPHOLSTERY", status: "COMPLETED", wipType: "HEADBOARD" },
      ],
    }),
  );
  assert.equal(cards.length, 2);
});

test("pickRelevantUphCards: itemCategory match is case-insensitive ('bedframe')", () => {
  const cards = dp.pickRelevantUphCards(
    po({
      itemCategory: "bedframe",
      specialOrder: "headboard only",
      jobCards: [
        { departmentCode: "UPHOLSTERY", status: "COMPLETED", wipType: "divan" },
        { departmentCode: "UPHOLSTERY", status: "COMPLETED", wipType: "HEADBOARD" },
      ],
    }),
  );
  // wipType comparison is also uppercased — lowercase "divan" still dropped.
  assert.equal(cards.length, 1);
  assert.equal(cards[0].wipType, "HEADBOARD");
});

test("pickRelevantUphCards: missing jobCards array yields empty list", () => {
  const cards = dp.pickRelevantUphCards({ id: "x", status: "IN_PROGRESS" });
  assert.equal(cards.length, 0);
});

// ---------------------------------------------------------------------------
// poInPlanning — PO still in production: has upholstery cards, at least one
// not COMPLETED/TRANSFERRED, not CANCELLED/COMPLETED, not CO-sourced.
// ---------------------------------------------------------------------------
test("poInPlanning: in-progress upholstery card -> true", () => {
  assert.equal(dp.poInPlanning(po()), true);
});

test("poInPlanning: COMPLETED PO status -> false", () => {
  assert.equal(dp.poInPlanning(po({ status: "COMPLETED" })), false);
});

test("poInPlanning: CANCELLED PO status -> false", () => {
  assert.equal(dp.poInPlanning(po({ status: "CANCELLED" })), false);
});

test("poInPlanning: CO-sourced PO (consignmentOrderId set) -> false", () => {
  assert.equal(dp.poInPlanning(po({ consignmentOrderId: "co-99" })), false);
});

test("poInPlanning: pillow with a card before PACKING in progress -> true", () => {
  assert.equal(
    dp.poInPlanning(
      po({ productCode: "LONG PILLOW", jobCards: [{ departmentCode: "FAB_CUT", status: "IN_PROGRESS" }] }),
    ),
    true,
  );
});

test("poInPlanning: no upholstery cards and not a pillow -> false (unchanged)", () => {
  assert.equal(
    dp.poInPlanning(
      po({ productCode: "SEAT CUSHION", jobCards: [{ departmentCode: "FAB_CUT", status: "IN_PROGRESS" }] }),
    ),
    false,
  );
});

test("isPillow: matches PILLOW in the product code or name, any case", () => {
  assert.equal(dp.isPillow({ productCode: "SQUARE PILLOW RDM" }), true);
  assert.equal(dp.isPillow({ productCode: "P-01", productName: "Long pillow" }), true);
  assert.equal(dp.isPillow({ productCode: "SEAT CUSHION", productName: "Seat cushion" }), false);
  assert.equal(dp.isPillow({}), false);
});

test("poReadyForDelivery: non-pillow accessory still waits for PACKING (PO COMPLETED)", () => {
  const cushion = (status, pack) =>
    po({
      status,
      itemCategory: "ACCESSORY",
      productCode: "SEAT CUSHION",
      jobCards: [
        { departmentCode: "FAB_SEW", status: "COMPLETED" },
        { departmentCode: "FOAM", status: "COMPLETED" },
        { departmentCode: "PACKING", status: pack },
      ],
    });
  assert.equal(dp.poReadyForDelivery(cushion("IN_PROGRESS", "PENDING"), EMPTY_LINKED), false);
  assert.equal(dp.poReadyForDelivery(cushion("COMPLETED", "COMPLETED"), EMPTY_LINKED), true);
});

test("poInPlanning: no upholstery cards, only PACKING left -> false", () => {
  assert.equal(
    dp.poInPlanning(
      po({
        jobCards: [
          { departmentCode: "FIBRE", status: "COMPLETED" },
          { departmentCode: "PACKING", status: "PENDING" },
        ],
      }),
    ),
    false,
  );
});

test("poInPlanning: all upholstery cards COMPLETED -> false (production done)", () => {
  assert.equal(
    dp.poInPlanning(
      po({ jobCards: [{ departmentCode: "UPHOLSTERY", status: "COMPLETED" }] }),
    ),
    false,
  );
});

test("poInPlanning: TRANSFERRED counts as done — all TRANSFERRED -> false", () => {
  assert.equal(
    dp.poInPlanning(
      po({
        jobCards: [{ departmentCode: "UPHOLSTERY", status: "TRANSFERRED" }],
      }),
    ),
    false,
  );
});

test("poInPlanning: one done + one in-progress upholstery card -> true", () => {
  // "some" not yet done -> still in planning.
  assert.equal(
    dp.poInPlanning(
      po({
        jobCards: [
          { departmentCode: "UPHOLSTERY", status: "COMPLETED" },
          { departmentCode: "UPHOLSTERY", status: "PENDING" },
        ],
      }),
    ),
    true,
  );
});

// ---------------------------------------------------------------------------
// poReadyForDelivery — production complete (all upholstery done), not
// CANCELLED, not CO-sourced, not already on a DO.
// ---------------------------------------------------------------------------
const EMPTY_LINKED = new Set();

test("poReadyForDelivery: all upholstery COMPLETED, not on a DO -> true", () => {
  assert.equal(
    dp.poReadyForDelivery(
      po({ jobCards: [{ departmentCode: "UPHOLSTERY", status: "COMPLETED" }] }),
      EMPTY_LINKED,
    ),
    true,
  );
});

test("poReadyForDelivery: all upholstery TRANSFERRED counts as ready -> true", () => {
  assert.equal(
    dp.poReadyForDelivery(
      po({ jobCards: [{ departmentCode: "UPHOLSTERY", status: "TRANSFERRED" }] }),
      EMPTY_LINKED,
    ),
    true,
  );
});

test("poReadyForDelivery: a not-yet-done upholstery card -> false", () => {
  assert.equal(
    dp.poReadyForDelivery(
      po({
        jobCards: [
          { departmentCode: "UPHOLSTERY", status: "COMPLETED" },
          { departmentCode: "UPHOLSTERY", status: "IN_PROGRESS" },
        ],
      }),
      EMPTY_LINKED,
    ),
    false,
  );
});

test("poReadyForDelivery: CANCELLED PO -> false", () => {
  assert.equal(
    dp.poReadyForDelivery(
      po({
        status: "CANCELLED",
        jobCards: [{ departmentCode: "UPHOLSTERY", status: "COMPLETED" }],
      }),
      EMPTY_LINKED,
    ),
    false,
  );
});

test("poReadyForDelivery: COMPLETED PO status is still ready if cards done", () => {
  // poReadyForDelivery only excludes CANCELLED (not COMPLETED) — a
  // COMPLETED PO with all upholstery done still qualifies as ready.
  assert.equal(
    dp.poReadyForDelivery(
      po({
        status: "COMPLETED",
        jobCards: [{ departmentCode: "UPHOLSTERY", status: "COMPLETED" }],
      }),
      EMPTY_LINKED,
    ),
    true,
  );
});

test("poReadyForDelivery: CO-sourced PO -> false", () => {
  assert.equal(
    dp.poReadyForDelivery(
      po({
        consignmentOrderId: "co-7",
        jobCards: [{ departmentCode: "UPHOLSTERY", status: "COMPLETED" }],
      }),
      EMPTY_LINKED,
    ),
    false,
  );
});

test("poReadyForDelivery: PO already on a DO (in linkedPOIds) -> false", () => {
  assert.equal(
    dp.poReadyForDelivery(
      po({
        id: "pord-99",
        jobCards: [{ departmentCode: "UPHOLSTERY", status: "COMPLETED" }],
      }),
      new Set(["pord-99"]),
    ),
    false,
  );
});

test("poReadyForDelivery: no upholstery cards, NOT yet COMPLETED -> false", () => {
  // Default status here is IN_PROGRESS — a non-upholstered route only becomes
  // ready once the PO itself flips to COMPLETED (see accessory tests below).
  assert.equal(
    dp.poReadyForDelivery(
      po({ jobCards: [{ departmentCode: "PACKING", status: "COMPLETED" }] }),
      EMPTY_LINKED,
    ),
    false,
  );
});

test("poReadyForDelivery: COMPLETED accessory (no upholstery, all cards done) -> true", () => {
  // ACCESSORY pillows / cushions finish via FAB_CUT -> FAB_SEW -> PACKING and
  // never get an UPHOLSTERY card. A COMPLETED PO with every card done is ready
  // to ship (BUG-2026-06-20-001: these used to be stuck out of Pending Delivery).
  assert.equal(
    dp.poReadyForDelivery(
      po({
        status: "COMPLETED",
        itemCategory: "ACCESSORY",
        productCode: "SQUARE PILLOW",
        jobCards: [
          { departmentCode: "FAB_CUT", status: "COMPLETED" },
          { departmentCode: "FAB_SEW", status: "COMPLETED" },
          { departmentCode: "PACKING", status: "COMPLETED" },
        ],
      }),
      EMPTY_LINKED,
    ),
    true,
  );
});

test("poReadyForDelivery: pillow with every card before PACKING done, PACKING pending -> true", () => {
  // PACKING only wraps finished goods, so it never gates delivery.
  assert.equal(
    dp.poReadyForDelivery(
      po({
        status: "IN_PROGRESS",
        itemCategory: "ACCESSORY",
        productCode: "SQUARE PILLOW",
        jobCards: [
          { departmentCode: "FAB_CUT", status: "COMPLETED" },
          { departmentCode: "FAB_SEW", status: "TRANSFERRED" },
          { departmentCode: "FIBRE", status: "COMPLETED" },
          { departmentCode: "PACKING", status: "PENDING" },
        ],
      }),
      EMPTY_LINKED,
    ),
    true,
  );
});

test("poReadyForDelivery: pillow still on FIBRE -> false", () => {
  assert.equal(
    dp.poReadyForDelivery(
      po({
        status: "IN_PROGRESS",
        itemCategory: "ACCESSORY",
        productCode: "SQUARE PILLOW",
        jobCards: [
          { departmentCode: "FAB_SEW", status: "COMPLETED" },
          { departmentCode: "FIBRE", status: "IN_PROGRESS" },
          { departmentCode: "PACKING", status: "PENDING" },
        ],
      }),
      EMPTY_LINKED,
    ),
    false,
  );
});

test("poReadyForDelivery: sofa still waits on UPHOLSTERY, not on earlier cards or PACKING", () => {
  const sofa = (uph) =>
    po({
      itemCategory: "SOFA",
      jobCards: [
        { departmentCode: "FAB_CUT", status: "PENDING" },
        { departmentCode: "UPHOLSTERY", status: uph },
        { departmentCode: "PACKING", status: "PENDING" },
      ],
    });
  assert.equal(dp.poReadyForDelivery(sofa("COMPLETED"), EMPTY_LINKED), true);
  assert.equal(dp.poReadyForDelivery(sofa("IN_PROGRESS"), EMPTY_LINKED), false);
});

test("poReadyForConsignment: CO pillow follows the same before-PACKING rule", () => {
  const co = (fibre) =>
    po({
      consignmentOrderId: "co-1",
      itemCategory: "ACCESSORY",
      productCode: "SQUARE PILLOW",
      jobCards: [
        { departmentCode: "FIBRE", status: fibre },
        { departmentCode: "PACKING", status: "PENDING" },
      ],
    });
  assert.equal(dp.poReadyForConsignment(co("COMPLETED"), EMPTY_LINKED), true);
  assert.equal(dp.poReadyForConsignment(co("IN_PROGRESS"), EMPTY_LINKED), false);
  assert.equal(dp.poInPlanningConsignment(co("IN_PROGRESS")), true);
});

test("poReadyForDelivery: BEDFRAME HB-only — stranded DIVAN card ignored, HB done -> true", () => {
  // The DIVAN card never completes for an HB-only BF PO. pickRelevantUphCards
  // drops it, so a packed headboard qualifies the row as ready.
  assert.equal(
    dp.poReadyForDelivery(
      po({
        itemCategory: "BEDFRAME",
        specialOrder: "Headboard Only",
        jobCards: [
          { departmentCode: "UPHOLSTERY", status: "PENDING", wipType: "DIVAN" },
          { departmentCode: "UPHOLSTERY", status: "COMPLETED", wipType: "HEADBOARD" },
        ],
      }),
      EMPTY_LINKED,
    ),
    true,
  );
});

// poInPlanning + poReadyForDelivery should be mutually exclusive for the
// same PO — a PO is either still in production or done, never both.
test("poInPlanning and poReadyForDelivery are mutually exclusive", () => {
  const inProd = po({
    jobCards: [{ departmentCode: "UPHOLSTERY", status: "IN_PROGRESS" }],
  });
  assert.equal(dp.poInPlanning(inProd), true);
  assert.equal(dp.poReadyForDelivery(inProd, EMPTY_LINKED), false);

  const done = po({
    jobCards: [{ departmentCode: "UPHOLSTERY", status: "COMPLETED" }],
  });
  assert.equal(dp.poInPlanning(done), false);
  assert.equal(dp.poReadyForDelivery(done, EMPTY_LINKED), true);
});

// ---------------------------------------------------------------------------
// buildLinkedPOIds — set of PO ids carried on a non-cancelled, non-virtual
// DO, built from delivery_order_items.
// ---------------------------------------------------------------------------
test("buildLinkedPOIds: collects productionOrderId from live DO items", () => {
  const set = dp.buildLinkedPOIds([
    {
      id: "do-1",
      status: "DELIVERED",
      items: [
        { productionOrderId: "pord-1" },
        { productionOrderId: "pord-2" },
      ],
    },
  ]);
  assert.equal(set.has("pord-1"), true);
  assert.equal(set.has("pord-2"), true);
  assert.equal(set.size, 2);
});

test("buildLinkedPOIds: CANCELLED DOs are skipped", () => {
  const set = dp.buildLinkedPOIds([
    { id: "do-1", status: "CANCELLED", items: [{ productionOrderId: "pord-1" }] },
  ]);
  assert.equal(set.has("pord-1"), false);
  assert.equal(set.size, 0);
});

test("buildLinkedPOIds: virtual DOs (id starts with 'virt-') are skipped", () => {
  const set = dp.buildLinkedPOIds([
    { id: "virt-abc", status: "DELIVERED", items: [{ productionOrderId: "pord-1" }] },
  ]);
  assert.equal(set.has("pord-1"), false);
});

test("buildLinkedPOIds: items with null productionOrderId are skipped", () => {
  const set = dp.buildLinkedPOIds([
    {
      id: "do-1",
      status: "DELIVERED",
      items: [
        { productionOrderId: null },
        { productionOrderId: "pord-5" },
      ],
    },
  ]);
  assert.equal(set.has("pord-5"), true);
  assert.equal(set.size, 1);
});

test("buildLinkedPOIds: DO with missing items array doesn't crash", () => {
  const set = dp.buildLinkedPOIds([{ id: "do-1", status: "DELIVERED" }]);
  assert.equal(set.size, 0);
});

test("buildLinkedPOIds: empty input -> empty set", () => {
  assert.equal(dp.buildLinkedPOIds([]).size, 0);
});

test("buildLinkedPOIds: dedupes a PO id appearing on two DOs", () => {
  const set = dp.buildLinkedPOIds([
    { id: "do-1", status: "DELIVERED", items: [{ productionOrderId: "pord-1" }] },
    { id: "do-2", status: "PENDING", items: [{ productionOrderId: "pord-1" }] },
  ]);
  assert.equal(set.size, 1);
  assert.equal(set.has("pord-1"), true);
});

// ---------------------------------------------------------------------------
// poReadyForConsignment(po, linkedPOIds) — CO mirror. Same upholstery gate as
// delivery + the accessory/pillow no-UPHOLSTERY fallback (BUG-2026-07-01-003:
// completed LONG PILLOW on CO-2606-003-01 was hard-dropped by the old inline
// filter). Requires a consignmentOrderId (SO-origin POs belong to Delivery).
// ---------------------------------------------------------------------------
const NONE = new Set();

test("poReadyForConsignment: SO-origin PO (no CO) -> false", () => {
  const p = po({ consignmentOrderId: undefined, jobCards: [{ departmentCode: "UPHOLSTERY", status: "COMPLETED" }] });
  assert.equal(dp.poReadyForConsignment(p, NONE), false);
});

test("poReadyForConsignment: CO sofa, all upholstery done -> true", () => {
  const p = po({ consignmentOrderId: "co-1", jobCards: [{ departmentCode: "UPHOLSTERY", status: "COMPLETED" }] });
  assert.equal(dp.poReadyForConsignment(p, NONE), true);
});

test("poReadyForConsignment: CO sofa, upholstery still in progress -> false", () => {
  const p = po({ consignmentOrderId: "co-1", jobCards: [{ departmentCode: "UPHOLSTERY", status: "IN_PROGRESS" }] });
  assert.equal(dp.poReadyForConsignment(p, NONE), false);
});

test("poReadyForConsignment: COMPLETED accessory pillow, no UPHOLSTERY card -> true (the fix)", () => {
  const p = po({
    consignmentOrderId: "co-1",
    itemCategory: "ACCESSORY",
    productCode: "SQUARE PILLOW",
    status: "COMPLETED",
    jobCards: [
      { departmentCode: "FAB_CUT", status: "COMPLETED" },
      { departmentCode: "FAB_SEW", status: "COMPLETED" },
      { departmentCode: "PACKING", status: "COMPLETED" },
    ],
  });
  assert.equal(dp.poReadyForConsignment(p, NONE), true);
});

test("poReadyForConsignment: accessory pillow done before PACKING (packing pending) -> true", () => {
  const p = po({
    consignmentOrderId: "co-1",
    itemCategory: "ACCESSORY",
    productCode: "SQUARE PILLOW",
    status: "IN_PRODUCTION",
    jobCards: [
      { departmentCode: "FAB_CUT", status: "COMPLETED" },
      { departmentCode: "FAB_SEW", status: "COMPLETED" },
      { departmentCode: "PACKING", status: "IN_PROGRESS" },
    ],
  });
  assert.equal(dp.poReadyForConsignment(p, NONE), true);
});

test("poReadyForConsignment: accessory pillow still on FAB_SEW -> false", () => {
  const p = po({
    consignmentOrderId: "co-1",
    itemCategory: "ACCESSORY",
    productCode: "SQUARE PILLOW",
    status: "IN_PRODUCTION",
    jobCards: [
      { departmentCode: "FAB_CUT", status: "COMPLETED" },
      { departmentCode: "FAB_SEW", status: "IN_PROGRESS" },
      { departmentCode: "PACKING", status: "PENDING" },
    ],
  });
  assert.equal(dp.poReadyForConsignment(p, NONE), false);
});

test("poReadyForConsignment: already linked to a CN -> false", () => {
  const p = po({ id: "pord-x", consignmentOrderId: "co-1", jobCards: [{ departmentCode: "UPHOLSTERY", status: "COMPLETED" }] });
  assert.equal(dp.poReadyForConsignment(p, new Set(["pord-x"])), false);
});

test("poReadyForConsignment: CANCELLED -> false", () => {
  const p = po({ consignmentOrderId: "co-1", status: "CANCELLED", jobCards: [{ departmentCode: "UPHOLSTERY", status: "COMPLETED" }] });
  assert.equal(dp.poReadyForConsignment(p, NONE), false);
});

test("poReadyForConsignment: ON_HOLD CO-PO with cards done -> false (parity with Delivery)", () => {
  // A held CO-PO is paused work — must NOT surface as ready-to-consign even if
  // its cards completed before the hold. DO excluded ON_HOLD; CN had drifted.
  const p = po({ consignmentOrderId: "co-1", status: "ON_HOLD", jobCards: [{ departmentCode: "UPHOLSTERY", status: "COMPLETED" }] });
  assert.equal(dp.poReadyForConsignment(p, NONE), false);
});

// ---------------------------------------------------------------------------
// poInPlanningConsignment — CO mirror of poInPlanning. Requires a CO link;
// shares pickRelevantUphCards + the scoped-repair fallback so it can't drift
// from the ready gate (the CN Planning tab had a hand-inlined raw filter).
// ---------------------------------------------------------------------------
test("poInPlanningConsignment: CO sofa, upholstery in progress -> true", () => {
  const p = po({ consignmentOrderId: "co-1", jobCards: [{ departmentCode: "UPHOLSTERY", status: "IN_PROGRESS" }] });
  assert.equal(dp.poInPlanningConsignment(p), true);
});

test("poInPlanningConsignment: SO-origin PO (no CO) -> false", () => {
  const p = po({ consignmentOrderId: undefined, jobCards: [{ departmentCode: "UPHOLSTERY", status: "IN_PROGRESS" }] });
  assert.equal(dp.poInPlanningConsignment(p), false);
});

test("poInPlanningConsignment: CO sofa, all upholstery done -> false (production done)", () => {
  const p = po({ consignmentOrderId: "co-1", jobCards: [{ departmentCode: "UPHOLSTERY", status: "COMPLETED" }] });
  assert.equal(dp.poInPlanningConsignment(p), false);
});

test("poInPlanningConsignment: CO COMPLETED/CANCELLED -> false", () => {
  const done = po({ consignmentOrderId: "co-1", status: "COMPLETED", jobCards: [{ departmentCode: "UPHOLSTERY", status: "COMPLETED" }] });
  assert.equal(dp.poInPlanningConsignment(done), false);
  const cancelled = po({ consignmentOrderId: "co-1", status: "CANCELLED", jobCards: [{ departmentCode: "UPHOLSTERY", status: "IN_PROGRESS" }] });
  assert.equal(dp.poInPlanningConsignment(cancelled), false);
});

test("poInPlanningConsignment: BEDFRAME HB-only — stranded DIVAN in progress ignored, HB done -> false", () => {
  // pickRelevantUphCards drops the never-completing DIVAN card, so an HB-only
  // CO-BF whose headboard is done is NOT still in planning (the raw inline
  // filter would have kept waiting on the DIVAN card forever).
  const p = po({
    consignmentOrderId: "co-1",
    itemCategory: "BEDFRAME",
    specialOrder: "Headboard Only",
    jobCards: [
      { departmentCode: "UPHOLSTERY", status: "IN_PROGRESS", wipType: "DIVAN" },
      { departmentCode: "UPHOLSTERY", status: "COMPLETED", wipType: "HEADBOARD" },
    ],
  });
  assert.equal(dp.poInPlanningConsignment(p), false);
});

// ---------------------------------------------------------------------------
// buildCnReadyPlanning — the shared CN Planning/Pending-CN row builder used by
// BOTH note.tsx and GET /api/consignment-notes/ready-planning. Guards against
// the two surfaces drifting: the endpoint's rows must equal what the page would
// have computed client-side (verified live 2026-07-14; this locks it in).
// ---------------------------------------------------------------------------
function cnPo(overrides = {}) {
  return {
    id: overrides.id ?? "pord-cn",
    poNo: overrides.poNo ?? "PO-CN-1",
    status: overrides.status ?? "IN_PROGRESS",
    consignmentOrderId:
      "consignmentOrderId" in overrides ? overrides.consignmentOrderId : "co-1",
    companyCOId: overrides.companyCOId ?? "",
    customerId: overrides.customerId,
    customerName: overrides.customerName ?? "Houzs",
    customerState: overrides.customerState ?? "KL",
    productCode: overrides.productCode ?? "P1",
    itemCategory: overrides.itemCategory ?? "SOFA",
    quantity: overrides.quantity ?? 1,
    targetEndDate: overrides.targetEndDate ?? "2026-07-06",
    jobCards:
      overrides.jobCards ??
      [{ departmentCode: "UPHOLSTERY", status: "IN_PROGRESS" }],
  };
}

test("buildCnReadyPlanning: splits Planning (in production) vs Pending CN (done, not consigned)", () => {
  const inProd = cnPo({ id: "a", jobCards: [{ departmentCode: "UPHOLSTERY", status: "IN_PROGRESS" }] });
  const doneReady = cnPo({ id: "b", productCode: "P2", jobCards: [{ departmentCode: "UPHOLSTERY", status: "COMPLETED", completedDate: "2026-07-05" }] });
  const doneConsigned = cnPo({ id: "c", jobCards: [{ departmentCode: "UPHOLSTERY", status: "COMPLETED" }] });
  const soOrigin = cnPo({ id: "d", consignmentOrderId: undefined, jobCards: [{ departmentCode: "UPHOLSTERY", status: "IN_PROGRESS" }] });

  const out = dp.buildCnReadyPlanning({
    allPOs: [inProd, doneReady, doneConsigned, soOrigin],
    coMap: new Map([["co-1", { hookkaExpectedDD: "2026-07-10", companyCOId: "CO-2607-002", customerId: "cust-9" }]]),
    cnLinkedPOIds: new Set(["c"]), // 'c' already on a CN → excluded from ready
    cnLinkedCustomersLegacy: new Set(),
    productM3Map: new Map([["P2", 1.5]]),
  });

  assert.deepEqual(out.planning.map((r) => r.id), ["a"]); // SO-origin 'd' excluded
  assert.deepEqual(out.ready.map((r) => r.id), ["b"]);    // 'c' deduped out
  const b = out.ready[0];
  assert.equal(b.consignmentOrderNo, "CO-2607-002"); // from coMap fallback
  assert.equal(b.customerId, "cust-9");              // po.customerId absent → coMap
  assert.equal(b.hookkaExpectedDD, "2026-07-10");    // coMap wins over targetEndDate
  assert.equal(b.unitM3, 1.5);                       // productM3Map
  assert.equal(b.uphCompletedDate, "2026-07-05");    // latest UPH completedDate
});

test("buildCnReadyPlanning: legacy-customer dedup hides an otherwise-ready PO", () => {
  const done = cnPo({ id: "e", customerId: "legacy-cust", jobCards: [{ departmentCode: "UPHOLSTERY", status: "COMPLETED" }] });
  const out = dp.buildCnReadyPlanning({
    allPOs: [done],
    coMap: new Map(),
    cnLinkedPOIds: new Set(),
    cnLinkedCustomersLegacy: new Set(["legacy-cust"]),
    productM3Map: new Map(),
  });
  assert.deepEqual(out.ready.map((r) => r.id), []); // hidden by legacy-customer dedup
});

// ---------------------------------------------------------------------------
// DEV-05 / PRD T-014 R2 + R12 — stock orders and the moment they become
// deliverable.
//
// A production order built for stock has no customer behind it: it is booked
// against the internal Factory Stock customer. Before the gate below, a
// finished stock order walked straight into Pending Delivery and could be
// picked onto a real customer's delivery note — where the invoice then
// resolved back through the production order to a placeholder at price zero.
//
// Allocation moves salesOrderId to the customer's own order. From that moment
// the piece IS that order's piece and flows through delivery, the one-customer
// check and the invoice with no special case anywhere. So the gate asks
// whether the order still belongs to the STOCK order, not whether it was born
// for stock — `is_stock` records how a piece came into the world and stays
// true for life.
// ---------------------------------------------------------------------------
const FINISHED = [{ departmentCode: "UPHOLSTERY", status: "COMPLETED" }];

test("R2: a finished but UNALLOCATED stock order is not deliverable", () => {
  assert.equal(
    dp.poReadyForDelivery(
      po({
        jobCards: FINISHED,
        isStock: true,
        stockOriginSoId: "so-stock",
        salesOrderId: "so-stock",
      }),
      EMPTY_LINKED,
    ),
    false,
    "unallocated stock must never reach a customer's delivery note",
  );
});

test("R12: once allocated, the same order IS deliverable", () => {
  assert.equal(
    dp.poReadyForDelivery(
      po({
        jobCards: FINISHED,
        isStock: true,
        stockOriginSoId: "so-stock",
        salesOrderId: "so-customer",
      }),
      EMPTY_LINKED,
    ),
    true,
    "the allocation, not the birth link, decides who owns the piece",
  );
});

test("R12: is_stock alone does not block — it records birth, not ownership", () => {
  // A stock-born order whose origin was never recorded (legacy row) must not
  // be blocked forever on a flag nobody can clear.
  assert.equal(
    dp.poReadyForDelivery(
      po({ jobCards: FINISHED, isStock: true, stockOriginSoId: null }),
      EMPTY_LINKED,
    ),
    true,
  );
});

// ---------------------------------------------------------------------------
// HK-0141 — the SO's pillow (ACCESSORY, no UPHOLSTERY card) ships packed with
// the sofa, so the sofa's Set Status counts it.
// ---------------------------------------------------------------------------
function setInputs(allPOs) {
  return {
    allPOs,
    linkedPOIds: new Set(),
    soMap: new Map(),
    soRefMap: new Map(),
    poValMap: new Map(),
    soPriceByProduct: new Map(),
    productM3Map: new Map(),
  };
}
const UPH_DONE = [
  { departmentCode: "UPHOLSTERY", status: "COMPLETED" },
  { departmentCode: "PACKING", status: "COMPLETED" },
];
const sofaPiece = (id) => ({
  ...po({ id, salesOrderId: "so-1", jobCards: UPH_DONE }),
  poNo: id,
  productName: "SOFA 5540 1A",
});
const pillowPO = (status, cardStatus) => ({
  ...po({
    id: "pillow",
    status,
    itemCategory: "ACCESSORY",
    salesOrderId: "so-1",
    jobCards: [
      { departmentCode: "FAB_SEW", status: cardStatus },
      { departmentCode: "PACKING", status: cardStatus },
    ],
  }),
  poNo: "pillow",
  productName: "SOFA SQUARE PILLOW (16\"X16\")",
});

test("HK-0141: pillow still sewing -> sofa set 3/4, not complete", () => {
  const { ready } = dp.buildReadyPlanning(
    setInputs([sofaPiece("a"), sofaPiece("b"), sofaPiece("c"), pillowPO("IN_PROGRESS", "IN_PROGRESS")]),
  );
  const sofa = ready.find((r) => r.id === "a");
  assert.equal(sofa.setTotalSiblings, 4);
  assert.equal(sofa.setReadySiblings, 3);
  assert.equal(sofa.setComplete, false);
});

test("HK-0141: pillow completed -> sofa set 4/4 complete", () => {
  const { ready } = dp.buildReadyPlanning(
    setInputs([sofaPiece("a"), sofaPiece("b"), sofaPiece("c"), pillowPO("COMPLETED", "COMPLETED")]),
  );
  const sofa = ready.find((r) => r.id === "a");
  assert.equal(sofa.setTotalSiblings, 4);
  assert.equal(sofa.setReadySiblings, 4);
  assert.equal(sofa.setComplete, true);
});

// HK-0153 — an accessory with an UPHOLSTERY card (A01 armrest, SB02 sandback,
// BC05-MF back cushion of an 8211 sofa) already counted in the sofa's set; it
// is now also held back until the whole set is ready, so 1 SO ships on 1 DO.
const accPO = (id, salesOrderId, jobCards) => ({
  ...po({ id, itemCategory: "ACCESSORY", salesOrderId, jobCards }),
  poNo: id,
  productName: "ARMREST 01",
});
const UPH_OPEN = [
  { departmentCode: "UPHOLSTERY", status: "IN_PROGRESS" },
  { departmentCode: "PACKING", status: "PENDING" },
];

const sofa8211 = (id, jobCards = UPH_DONE) => ({ ...sofaPiece(id), jobCards, productCode: "8211-6FT" });

test("HK-0153: ready armrest of an unfinished 8211 set is not selectable", () => {
  const { ready } = dp.buildReadyPlanning(
    setInputs([sofa8211("a", UPH_OPEN), accPO("arm", "so-1", UPH_DONE)]),
  );
  const arm = ready.find((r) => r.id === "arm");
  assert.equal(arm.setTotalSiblings, 2);
  assert.equal(arm.setReadySiblings, 1);
  assert.equal(arm.setComplete, false);
});

test("HK-0153: the same holds for an 8210 sofa", () => {
  const sofa8210 = { ...sofa8211("a", UPH_OPEN), productCode: "8210-3S" };
  const { ready } = dp.buildReadyPlanning(setInputs([sofa8210, accPO("arm", "so-1", UPH_DONE)]));
  assert.equal(ready.find((r) => r.id === "arm").setComplete, false);
});

test("HK-0153: armrest ships once the whole 8211 set is ready", () => {
  const { ready } = dp.buildReadyPlanning(setInputs([sofa8211("a"), accPO("arm", "so-1", UPH_DONE)]));
  assert.equal(ready.find((r) => r.id === "arm").setComplete, true);
});

test("a ready armrest waits for the sofa of any model (owner 2026-12-29)", () => {
  const sofa5540 = { ...sofaPiece("a"), jobCards: UPH_OPEN, productCode: "5540-1A(LHF)" };
  const { ready } = dp.buildReadyPlanning(setInputs([sofa5540, accPO("arm", "so-1", UPH_DONE)]));
  const arm = ready.find((r) => r.id === "arm");
  assert.deepEqual([arm.setReadySiblings, arm.setTotalSiblings, arm.setComplete], [1, 2, false]);
  assert.equal(arm.setPendingItems.length, 1);
});

test("HK-0153: accessory-only SO still ships per piece", () => {
  const { ready } = dp.buildReadyPlanning(
    setInputs([accPO("arm1", "so-2", UPH_DONE), accPO("arm2", "so-2", UPH_OPEN)]),
  );
  const arm = ready.find((r) => r.id === "arm1");
  assert.deepEqual([arm.setReadySiblings, arm.setTotalSiblings, arm.setComplete], [1, 2, true]);
});

// Owner 2026-12-29: "I do not want to see a dash", "a single one just shows 1/1".
const figures = (allPOs, linked = []) =>
  dp.buildReadyPlanning({ ...setInputs(allPOs), linkedPOIds: new Set(linked) }).ready
    .map((r) => `${r.id} ${r.setReadySiblings}/${r.setTotalSiblings} ${r.setComplete}`);
const bed = (id, jobCards = UPH_DONE, salesOrderId = "so-1") => ({ ...po({ id, itemCategory: "BEDFRAME", salesOrderId, jobCards }), poNo: id });
const pillows = (n, open = 0) =>
  Array.from({ length: n }, (_, i) => ({ ...(i < open ? pillowPO("IN_PROGRESS", "IN_PROGRESS") : pillowPO("COMPLETED", "COMPLETED")), id: `p${i}` }));

test("an order of pillows only is a set: it waits for the last one", () => {
  assert.deepEqual(figures(pillows(3)), ["p0 3/3 true", "p1 3/3 true", "p2 3/3 true"]);
  assert.deepEqual(figures(pillows(3, 1)), ["p1 2/3 false", "p2 2/3 false"]);
});

test("a bed shows how much of its order is ready and still ships on its own; a single one is 1/1", () => {
  assert.deepEqual(figures([bed("a"), bed("b", UPH_OPEN), bed("c", UPH_OPEN)]), ["a 1/3 true"]);
  assert.deepEqual(figures([bed("a")]), ["a 1/1 true"]);
  assert.deepEqual(figures([bed("a"), bed("b", UPH_OPEN)], ["b"]), ["a 1/1 true"], "what is on a DO is no longer waited for");
  assert.deepEqual(figures([bed("a", UPH_DONE, ""), bed("b", UPH_OPEN, "")]), ["a 1/1 true"], "no order: not one order together");
});

test("pillows beside a bed wait for each other, not for the bed", () => {
  assert.deepEqual(figures([bed("a", UPH_OPEN), ...pillows(2)]), ["p0 2/2 true", "p1 2/2 true"]);
  assert.deepEqual(figures([bed("a"), ...pillows(2, 1)]), ["a 2/3 true", "p1 1/2 false"]);
});

test("every accessory of a sofa order is counted in its set (owner 2026-12-29)", () => {
  const cushion = { ...pillowPO("IN_PROGRESS", "IN_PROGRESS"), id: "cushion", productName: "SEAT CUSHION" };
  const { ready } = dp.buildReadyPlanning(setInputs([sofaPiece("a"), cushion]));
  const sofa = ready.find((r) => r.id === "a");
  assert.deepEqual([sofa.setReadySiblings, sofa.setTotalSiblings, sofa.setComplete], [1, 2, false]);
  // One that has no step to make, such as a charge, keeps nobody waiting.
  const charge = { ...cushion, jobCards: [] };
  assert.equal(dp.buildReadyPlanning(setInputs([sofaPiece("a"), charge])).ready.find((r) => r.id === "a").setTotalSiblings, 1);
});

// HK-0153 follow-up: ticking a row of an incomplete set does nothing, so the
// page says why (YH, 16 Nov: "Yes, add hint").
test("HK-0153: incompleteSetHint names each waiting SO once", () => {
  const row = (salesOrderNo, ready, total) => ({
    salesOrderNo,
    setReadySiblings: ready,
    setTotalSiblings: total,
    setComplete: ready === total,
  });
  assert.equal(dp.incompleteSetHint([row("SO-1", 2, 2)]), "");
  assert.equal(
    dp.incompleteSetHint([row("SO-2610-078", 3, 7), row("SO-2610-078", 3, 7), row("SO-9", 1, 1)]),
    "Waiting for the full set: SO-2610-078 (3/7 ready). Create DO appears when every piece is ready.",
  );
  assert.equal(
    dp.incompleteSetHint([row("SO-A", 3, 7), row("SO-B", 4, 5)]),
    "Waiting for the full set: SO-A (3/7 ready), SO-B (4/5 ready). Create DO appears when every piece is ready.",
  );
});

// Owner 2026-12-21: the sofa rows said 7/7 while the pillows counted in it showed a dash.
test("pillow of a ready sofa set shows the set's count too", () => {
  const { ready } = dp.buildReadyPlanning(
    setInputs([sofaPiece("a"), sofaPiece("b"), sofaPiece("c"), pillowPO("COMPLETED", "COMPLETED")]),
  );
  const pillow = ready.find((r) => r.itemCategory === "ACCESSORY");
  assert.equal(pillow.setTotalSiblings, 4);
  assert.equal(pillow.setReadySiblings, 4);
  assert.equal(pillow.setComplete, true);
});

test("two sofa pieces and three pillows are one set of five (owner 2026-12-29)", () => {
  const pillows = ["p1", "p2", "p3"].map((id) => ({ ...pillowPO("COMPLETED", "COMPLETED"), id }));
  const shown = (second) =>
    dp.buildReadyPlanning(setInputs([sofaPiece("a"), second, ...pillows])).ready.map((r) => `${r.setReadySiblings}/${r.setTotalSiblings} ${r.setComplete}`);
  assert.deepEqual(shown({ ...sofaPiece("b"), jobCards: UPH_OPEN }), Array(4).fill("4/5 false"));
  assert.deepEqual(shown(sofaPiece("b")), Array(5).fill("5/5 true"));
});

test("a pillow whose sofa has left on a DO is not kept waiting", () => {
  const inputs = setInputs([sofaPiece("a"), sofaPiece("b"), pillowPO("COMPLETED", "COMPLETED")]);
  const { ready } = dp.buildReadyPlanning({ ...inputs, linkedPOIds: new Set(["a", "b"]) });
  assert.deepEqual(ready.map((r) => [r.id, r.setTotalSiblings, r.setComplete]), [["pillow", 1, true]]);
});

test("an incomplete set says what it is waiting for (owner 2026-12-21)", () => {
  const { ready } = dp.buildReadyPlanning(
    setInputs([sofaPiece("a"), sofaPiece("b"), sofaPiece("c"), pillowPO("IN_PROGRESS", "IN_PROGRESS")]),
  );
  const sofa = ready.find((r) => r.id === "a");
  assert.equal(sofa.setPendingItems.length, 1);
  assert.match(sofa.setPendingItems[0], /pillow/i);
  const done = dp.buildReadyPlanning(setInputs([sofaPiece("a"), pillowPO("COMPLETED", "COMPLETED")])).ready.find((r) => r.id === "a");
  assert.deepEqual(done.setPendingItems, []);
});
