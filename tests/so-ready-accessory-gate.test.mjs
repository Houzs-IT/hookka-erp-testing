// ---------------------------------------------------------------------------
// so-ready-accessory-gate.test.mjs — BUG-2026-10-01-241 (DEV-08).
//
// An SO with a sofa + pillows flipped to READY_TO_SHIP the moment the sofa's
// UPHOLSTERY cards were done, while the pillows were still on Fab Sew. The
// READY_TO_SHIP gate checks each sibling PO's UPHOLSTERY cards; a pillow PO
// (FAB_CUT → FAB_SEW → PACKING) has none, and "none" was read as "done".
//
// Fix: a sibling with no UPHOLSTERY card counts only once the PO itself is
// COMPLETED (or CANCELLED). One predicate, siblingUphGateDone, is shared by the
// SO forward cascade, its CO twin, and the SO rollback, so the directions agree.
//
// These run the real cascade functions against an in-memory DB stub.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const {
  siblingUphGateDone,
  cascadeUpholsteryToSO,
  cascadeUpholsteryToCO,
  cascadeUpholsteryRollbackToSO,
  upholsteryOutcome,
} = await import("../src/api/routes/production-orders/_helpers.ts");

function fakeDb({ orders, pos, jcs }) {
  const run = (sql, args) => {
    let m;
    if (/^SELECT \* FROM production_orders WHERE id = \?/.test(sql)) {
      return { first: pos.find((p) => p.id === args[0]) ?? null };
    }
    if ((m = /FROM (sales_orders|consignment_orders) WHERE id = \?/.exec(sql)) && /^SELECT/.test(sql)) {
      return { first: orders.find((o) => o.id === args[0]) ?? null };
    }
    if ((m = /FROM production_orders WHERE (salesOrderId|consignmentOrderId) = \?/.exec(sql))) {
      return { all: pos.filter((p) => p[m[1]] === args[0]) };
    }
    if (/FROM job_cards\s+WHERE departmentCode <> 'PACKING'/.test(sql)) {
      return { all: jcs.filter((j) => j.departmentCode !== "PACKING" && args.includes(j.productionOrderId)) };
    }
    // The set-based Upholstery check: every id it names, in one statement.
    if ((m = /^SELECT id, status FROM (?:sales_orders|consignment_orders) WHERE id IN/.exec(sql))) {
      return { all: orders.filter((o) => args.includes(o.id)) };
    }
    if ((m = /FROM production_orders WHERE (salesOrderId|consignmentOrderId) IN/.exec(sql))) {
      return { all: pos.filter((p) => args.includes(p[m[1]])) };
    }
    if ((m = /FROM job_cards jc JOIN production_orders po .*departmentCode <> 'PACKING' AND po\.(\w+) IN/s.exec(sql))) {
      const mine = pos.filter((p) => args.includes(p[m[1]])).map((p) => p.id);
      return { all: jcs.filter((j) => j.departmentCode !== "PACKING" && mine.includes(j.productionOrderId)) };
    }
    if ((m = /UPDATE (?:sales|consignment)_orders SET status = '(\w+)'.*WHERE id IN/s.exec(sql))) {
      for (const o of orders) if (args.includes(o.id)) o.status = m[1];
      return {};
    }
    if ((m = /UPDATE production_orders SET stockedIn = (\d) WHERE id IN/.exec(sql))) {
      for (const p of pos) if (args.includes(p.id)) p.stockedIn = Number(m[1]);
      return {};
    }
    if ((m = /UPDATE (?:sales|consignment)_orders SET status = '(\w+)'.*WHERE id = \?/s.exec(sql))) {
      const o = orders.find((x) => x.id === args[args.length - 1]);
      if (o) o.status = m[1];
      return {};
    }
    if ((m = /UPDATE production_orders SET stockedIn = (\d) WHERE id = \?/.exec(sql))) {
      const p = pos.find((x) => x.id === args[0]);
      if (p) p.stockedIn = Number(m[1]);
      return {};
    }
    if (/^\s*INSERT INTO (so|co)_status_changes/.test(sql)) return {};
    if (/CREATE TABLE|CREATE INDEX|ALTER TABLE/i.test(sql)) return {};
    throw new Error(`fakeDb: unhandled SQL: ${sql.slice(0, 120)}`);
  };
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => run(sql, args).first ?? null,
    all: async () => ({ results: run(sql, args).all ?? [] }),
    run: async () => (run(sql, args), { success: true }),
    _exec: () => run(sql, args),
  });
  return {
    prepare: (sql) => stmt(sql),
    batch: async (stmts) => stmts.map((s) => ({ success: true, results: s._exec().all ?? [] })),
    exec: async () => ({}),
  };
}

const uph = (poId, status) => ({
  id: `jc-uph-${poId}`,
  productionOrderId: poId,
  departmentCode: "UPHOLSTERY",
  status,
  wipType: "SOFA_BASE",
});

function soScenario({ soStatus = "IN_PRODUCTION", sofaUph = "COMPLETED", pillowStatus = "IN_PROGRESS" } = {}) {
  return {
    orders: [{ id: "so-1", status: soStatus }],
    pos: [
      { id: "po-sofa", poNo: "SO-1-01", salesOrderId: "so-1", itemCategory: "SOFA", status: "IN_PROGRESS", stockedIn: 0 },
      { id: "po-pillow", poNo: "SO-1-02", salesOrderId: "so-1", itemCategory: "ACCESSORY", productCode: "SQUARE PILLOW", status: pillowStatus, stockedIn: 0 },
    ],
    jcs: [uph("po-sofa", sofaUph)],
  };
}

test("siblingUphGateDone: no card at all needs the PO itself COMPLETED or CANCELLED", () => {
  assert.equal(siblingUphGateDone({ status: "IN_PROGRESS" }, []), false);
  assert.equal(siblingUphGateDone({ status: "PENDING" }, []), false);
  assert.equal(siblingUphGateDone({ status: "ON_HOLD" }, []), false);
  assert.equal(siblingUphGateDone({ status: "COMPLETED" }, []), true);
  assert.equal(siblingUphGateDone({ status: "CANCELLED" }, []), true);
  assert.equal(siblingUphGateDone(undefined, []), false);
});

test("siblingUphGateDone: with UPHOLSTERY cards, the cards decide (unchanged)", () => {
  const U = "UPHOLSTERY";
  assert.equal(siblingUphGateDone({ status: "IN_PROGRESS" }, [{ status: "COMPLETED", departmentCode: U }, { status: "TRANSFERRED", departmentCode: U }]), true);
  assert.equal(siblingUphGateDone({ status: "COMPLETED" }, [{ status: "COMPLETED", departmentCode: U }, { status: "WAITING", departmentCode: U }]), false);
  // An unscanned earlier card does not hold a sofa back.
  assert.equal(siblingUphGateDone({ status: "IN_PROGRESS" }, [{ status: "PENDING", departmentCode: "FAB_CUT" }, { status: "COMPLETED", departmentCode: U }]), true);
});

test("siblingUphGateDone: no UPHOLSTERY card, every card before PACKING done -> done", () => {
  const pillow = { status: "IN_PROGRESS", productCode: "SQUARE PILLOW" };
  assert.equal(siblingUphGateDone(pillow, [{ status: "COMPLETED", departmentCode: "FAB_SEW" }, { status: "COMPLETED", departmentCode: "FIBRE" }]), true);
  assert.equal(siblingUphGateDone(pillow, [{ status: "COMPLETED", departmentCode: "FAB_SEW" }, { status: "IN_PROGRESS", departmentCode: "FIBRE" }]), false);
  // Pillows only: any other no-UPHOLSTERY product still needs the PO COMPLETED.
  assert.equal(siblingUphGateDone({ status: "IN_PROGRESS", productCode: "SEAT CUSHION" }, [{ status: "COMPLETED", departmentCode: "FAB_SEW" }, { status: "COMPLETED", departmentCode: "FOAM" }]), false);
});

test("SO with sofa + pillow goes READY_TO_SHIP once the pillow FIBRE is done, PACKING still pending", async () => {
  const s = soScenario();
  s.jcs.push(
    { id: "jc-sew", productionOrderId: "po-pillow", departmentCode: "FAB_SEW", status: "COMPLETED" },
    { id: "jc-fib", productionOrderId: "po-pillow", departmentCode: "FIBRE", status: "COMPLETED" },
    { id: "jc-pack", productionOrderId: "po-pillow", departmentCode: "PACKING", status: "PENDING" },
  );
  await cascadeUpholsteryToSO(fakeDb(s), "po-pillow");
  assert.equal(s.orders[0].status, "READY_TO_SHIP");
});

test("pillow-only SO: READY_TO_SHIP at FIBRE done, back to IN_PRODUCTION if FIBRE is undone", async () => {
  const mk = (fibre, soStatus) => ({
    orders: [{ id: "so-2", status: soStatus }],
    pos: [{ id: "po-p", poNo: "SO-2-01", salesOrderId: "so-2", itemCategory: "ACCESSORY", productCode: "SQUARE PILLOW", status: "IN_PROGRESS", stockedIn: 0 }],
    jcs: [
      { id: "jc-fib", productionOrderId: "po-p", departmentCode: "FIBRE", status: fibre },
      { id: "jc-pack", productionOrderId: "po-p", departmentCode: "PACKING", status: "PENDING" },
    ],
  });
  const up = mk("COMPLETED", "IN_PRODUCTION");
  await cascadeUpholsteryToSO(fakeDb(up), "po-p");
  assert.equal(up.orders[0].status, "READY_TO_SHIP");
  const down = mk("IN_PROGRESS", "READY_TO_SHIP");
  await cascadeUpholsteryToSO(fakeDb(down), "po-p");
  assert.equal(down.orders[0].status, "IN_PRODUCTION");
});

test("SO stays IN_PRODUCTION when the sofa is upholstered but the pillow is still in progress", async () => {
  const s = soScenario();
  await cascadeUpholsteryToSO(fakeDb(s), "po-sofa");
  assert.equal(s.orders[0].status, "IN_PRODUCTION");
  assert.equal(s.pos[0].stockedIn, 0, "stockedIn is only stamped when the whole SO is ready");
});

test("SO flips to READY_TO_SHIP once the pillow PO is COMPLETED too", async () => {
  const s = soScenario({ pillowStatus: "COMPLETED" });
  await cascadeUpholsteryToSO(fakeDb(s), "po-pillow");
  assert.equal(s.orders[0].status, "READY_TO_SHIP");
  assert.equal(s.pos[0].stockedIn, 1);
});

test("a CANCELLED pillow does not hold the SO back", async () => {
  const s = soScenario({ pillowStatus: "CANCELLED" });
  await cascadeUpholsteryToSO(fakeDb(s), "po-sofa");
  assert.equal(s.orders[0].status, "READY_TO_SHIP");
});

test("a cancelled sofa, its cards cancelled with it, neither holds the order back nor pulls it back", async () => {
  // Finished dead stock given to a line cancels that line's own production.
  const mk = (soStatus) => {
    const s = soScenario({ soStatus });
    s.pos[1] = { ...s.pos[1], itemCategory: "SOFA", productCode: "5530", status: "CANCELLED" };
    s.jcs.push(uph("po-pillow", "CANCELLED"));
    return s;
  };
  for (const from of ["IN_PRODUCTION", "READY_TO_SHIP"]) {
    const s = mk(from);
    await cascadeUpholsteryToSO(fakeDb(s), "po-sofa");
    assert.equal(s.orders[0].status, "READY_TO_SHIP", from);
    assert.deepEqual(s.pos.map((p) => p.stockedIn), [1, 0]);
  }
  // The same rule for Scan many.
  const many = mk("IN_PRODUCTION");
  assert.deepEqual(upholsteryOutcome("IN_PRODUCTION", many.pos, many.jcs), { stockedIn: ["po-sofa"], status: "READY_TO_SHIP" });
  // Work still open on the other sofa: not ready. Nothing but cancelled ones: nothing to say.
  const open = soScenario({ sofaUph: "IN_PROGRESS", pillowStatus: "CANCELLED" });
  await cascadeUpholsteryToSO(fakeDb(open), "po-sofa");
  assert.equal(open.orders[0].status, "IN_PRODUCTION");
  assert.deepEqual(upholsteryOutcome("IN_PRODUCTION", [many.pos[1]], many.jcs), { stockedIn: [], status: null });
});

test("an SO already wrongly at READY_TO_SHIP drops back on the next cascade while the pillow is unfinished", async () => {
  const s = soScenario({ soStatus: "READY_TO_SHIP" });
  await cascadeUpholsteryToSO(fakeDb(s), "po-pillow");
  assert.equal(s.orders[0].status, "IN_PRODUCTION");
});

test("rollback uses the same gate: an unfinished pillow is not 'still ready'", async () => {
  const s = soScenario({ soStatus: "READY_TO_SHIP" });
  await cascadeUpholsteryRollbackToSO(fakeDb(s), "po-sofa", "tester");
  assert.equal(s.orders[0].status, "IN_PRODUCTION");

  const done = soScenario({ soStatus: "READY_TO_SHIP", pillowStatus: "COMPLETED" });
  await cascadeUpholsteryRollbackToSO(fakeDb(done), "po-sofa", "tester");
  assert.equal(done.orders[0].status, "READY_TO_SHIP");
});

test("class guard (C28): no READY_TO_SHIP gate in _helpers.ts treats zero UPHOLSTERY cards as done", () => {
  const src = readFileSync(new URL("../src/api/routes/production-orders/_helpers.ts", import.meta.url), "utf8");
  assert.ok(
    !/mine\.length === 0\)\s*return true/.test(src),
    "use siblingUphGateDone instead of a vacuous-true empty UPHOLSTERY set",
  );
  assert.equal(src.match(/siblingUphGateDone\(/g)?.length, 3, "definition + decideReadiness (SO + CO forward) + SO rollback");
});

test("CO twin: same gate for consignment orders", async () => {
  const mk = (pillowStatus) => ({
    orders: [{ id: "co-1", status: "IN_PRODUCTION" }],
    pos: [
      { id: "po-sofa", poNo: "CO-1-01", consignmentOrderId: "co-1", itemCategory: "SOFA", status: "IN_PROGRESS", stockedIn: 0 },
      { id: "po-pillow", poNo: "CO-1-02", consignmentOrderId: "co-1", itemCategory: "ACCESSORY", productCode: "SQUARE PILLOW", status: pillowStatus, stockedIn: 0 },
    ],
    jcs: [uph("po-sofa", "COMPLETED")],
  });
  const pending = mk("IN_PROGRESS");
  await cascadeUpholsteryToCO(fakeDb(pending), "po-sofa");
  assert.equal(pending.orders[0].status, "IN_PRODUCTION");

  const done = mk("COMPLETED");
  await cascadeUpholsteryToCO(fakeDb(done), "po-pillow");
  assert.equal(done.orders[0].status, "READY_TO_SHIP");
});

// HK-0118: SV-2610-036 was four SERVICE CHARGE POs (FAB_CUT → FAB_SEW →
// PACKING, no UPHOLSTERY card on the whole SO). Completing them flipped the SO
// to READY_TO_SHIP; un-completing them left it there, because the cascade
// returned early whenever the SO had no UPHOLSTERY card at all.
function noUphScenario(key, orderStatus, poStatus) {
  return {
    orders: [{ id: "o-1", status: orderStatus }],
    pos: [1, 2].map((n) => ({
      id: `po-${n}`, poNo: `SV-1-0${n}`, [key]: "o-1", itemCategory: "ACCESSORY", status: poStatus, stockedIn: 0,
    })),
    jcs: [],
  };
}

test("HK-0118: an SO with no UPHOLSTERY card drops back to IN_PRODUCTION once its POs are un-completed", async () => {
  const s = noUphScenario("salesOrderId", "READY_TO_SHIP", "PENDING");
  await cascadeUpholsteryToSO(fakeDb(s), "po-1");
  assert.equal(s.orders[0].status, "IN_PRODUCTION");

  const done = noUphScenario("salesOrderId", "READY_TO_SHIP", "COMPLETED");
  await cascadeUpholsteryToSO(fakeDb(done), "po-1");
  assert.equal(done.orders[0].status, "READY_TO_SHIP");

  const inProd = noUphScenario("salesOrderId", "IN_PRODUCTION", "COMPLETED");
  await cascadeUpholsteryToSO(fakeDb(inProd), "po-1");
  assert.equal(inProd.orders[0].status, "IN_PRODUCTION", "forward stays with cascadePoCompletionToSO");
});

test("HK-0118: CO twin drops back the same way", async () => {
  const c = noUphScenario("consignmentOrderId", "READY_TO_SHIP", "PENDING");
  await cascadeUpholsteryToCO(fakeDb(c), "po-1");
  assert.equal(c.orders[0].status, "IN_PRODUCTION");
});
