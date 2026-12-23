// ---------------------------------------------------------------------------
// branch-upstream — Foam Cutting is cut first and never waits for Webbing
// (owner 2026-12-23). BUG-2026-12-23-846. Every reader of the order inside a
// branch is checked on the SAME sofa cards: the lock, the stock movement and
// the expected balance.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { directUpstreamInBranch, branchEndsBelow } from "../src/api/lib/branch-upstream.ts";
import { sequenceBlockers } from "../src/api/lib/sequence-lock.ts";
import { poWipStanding, reconcileWip } from "../src/api/lib/wip-expected.ts";
import { planWipReset } from "../src/api/lib/wip-reset.ts";
import { applyWipInventoryChange } from "../src/api/routes/production-orders/_helpers.ts";

const PO = { id: "po1", quantity: 1, itemCategory: "SOFA", productCode: "5530-1NA", specialOrder: null };
const STEPS = [
  ["FAB_SEW", 1, "fabric"], ["WOOD_CUT", 2, "foam"], ["FRAMING", 3, "foam"], ["WEBBING", 4, "foam"],
  ["FOAM_CUTTING", 5, "foam"], ["FOAM", 6, "foam"], ["UPHOLSTERY", 8, ""],
];
const cards = (done = []) => STEPS.map(([d, sequence, branchKey]) => ({
  id: d, productionOrderId: "po1", departmentCode: d, sequence, branchKey, wipKey: "SOFA_BASE",
  wipType: "SOFA_BASE", wipLabel: `Base (${d})`, wipCode: `Base (${d})`, wipQty: 1,
  status: done.includes(d) ? "COMPLETED" : "WAITING",
}));
const ids = (xs) => xs.map((x) => x.id).sort();
const by = (cs, id) => cs.find((c) => c.id === id);

test("Foam Cutting draws from nothing; Foam Bonding draws from Webbing AND Foam Cutting", () => {
  const cs = cards();
  assert.deepEqual(directUpstreamInBranch(by(cs, "FOAM_CUTTING"), cs), []);
  assert.deepEqual(ids(directUpstreamInBranch(by(cs, "FOAM"), cs)), ["FOAM_CUTTING", "WEBBING"]);
  assert.deepEqual(ids(directUpstreamInBranch(by(cs, "WEBBING"), cs)), ["FRAMING"]);
  assert.deepEqual(ids(branchEndsBelow(by(cs, "UPHOLSTERY"), cs)), ["FAB_SEW", "FOAM"]);
});

test("a branch with cut foam but no Foam Bonding gives Upholstery both ends", () => {
  const cs = cards().filter((c) => c.id !== "FOAM");
  assert.deepEqual(ids(branchEndsBelow(by(cs, "UPHOLSTERY"), cs)), ["FAB_SEW", "FOAM_CUTTING", "WEBBING"]);
});

test("the lock: Foam Cutting is free, Foam Bonding waits for both", () => {
  const cs = cards(["WOOD_CUT", "FRAMING"]);
  assert.deepEqual(sequenceBlockers(by(cs, "FOAM_CUTTING"), cs), []);
  assert.deepEqual(ids(sequenceBlockers(by(cs, "FOAM"), cs)), ["FOAM_CUTTING", "WEBBING"]);
});

test("expected stock: finishing Foam Cutting leaves the webbed frame on the shelf", () => {
  const labels = (done) => poWipStanding(PO, cards(done)).map((x) => x.card.id).sort();
  assert.deepEqual(labels(["WOOD_CUT", "FRAMING", "WEBBING", "FOAM_CUTTING"]), ["FOAM_CUTTING", "WEBBING"]);
  assert.deepEqual(labels(["WOOD_CUT", "FRAMING", "WEBBING", "FOAM_CUTTING", "FOAM"]), ["FOAM"]);
});

// A ledger that understands the cascade's own statements.
function ledger() {
  const stock = new Map();
  const add = (code, n) => stock.set(code, (stock.get(code) ?? 0) + n);
  return {
    stock,
    prepare(sql) {
      let args = [];
      const st = {
        bind(...a) { args = a; return st; },
        async run() {
          if (/INSERT INTO wip_items/.test(sql)) add(args[1], args[5]);
          else if (/stockQty - \? WHERE code/.test(sql)) add(args[1], -args[0]);
          else if (/stockQty \+ \? WHERE code/.test(sql)) add(args[1], args[0]);
          else throw new Error(`unexpected write: ${sql}`);
          return { meta: { changes: 1 } };
        },
        async first() { return null; },
        async all() { return { results: [] }; },
      };
      return st;
    },
  };
}
const nonZero = (m) => Object.fromEntries([...m].filter(([, n]) => n !== 0).sort());

async function move(db, cs, id, to) {
  const card = by(cs, id);
  const prev = card.status;
  card.status = to;
  await applyWipInventoryChange(db, PO, card, to, cs, prev);
}

test("the moved stock equals the expected stock after every step, forward and back", async () => {
  for (const order of [
    ["WOOD_CUT", "FRAMING", "WEBBING", "FOAM_CUTTING", "FOAM"],
    ["FOAM_CUTTING", "WOOD_CUT", "FRAMING", "WEBBING", "FOAM"],
  ]) {
    const db = ledger();
    const cs = cards();
    const agree = (when) => {
      const want = {};
      for (const s of poWipStanding(PO, cs)) want[s.label] = (want[s.label] ?? 0) + s.qty;
      assert.deepEqual(nonZero(db.stock), Object.fromEntries(Object.entries(want).sort()), when);
    };
    for (const id of order) { await move(db, cs, id, "COMPLETED"); agree(`after ${id}`); }
    for (const id of [...order].reverse()) { await move(db, cs, id, "WAITING"); agree(`after undoing ${id}`); }
    assert.deepEqual(nonZero(db.stock), {});
  }
});

test("the reset plan is a difference per row and creates the missing rows", () => {
  const cs = cards(["WOOD_CUT"]);
  const stored = [{ id: "a", code: "Base (FRAMING)", stockQty: -218 }, { id: "b", code: "Old", stockQty: 4 }, { id: "c", code: "Old ", stockQty: 1 }];
  const plan = planWipReset(reconcileWip([PO], cs, stored), stored);
  assert.deepEqual(plan.updates.sort((x, y) => x.id.localeCompare(y.id)), [
    { id: "a", code: "Base (FRAMING)", before: -218, delta: 218 },
    { id: "b", code: "Old", before: 4, delta: -5 },
  ]);
  assert.deepEqual(plan.inserts, [{ code: "Base (WOOD_CUT)", qty: 1 }]);
});
