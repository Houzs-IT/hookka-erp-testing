// HK-0218: a SOFA set's fabric cut is ONE merged FAB_CUT card on the anchor
// order. Completing it must move the sibling orders off FAB_CUT too.
import test from "node:test";
import assert from "node:assert/strict";
import { frontierDept, refreshCurrentDepartment } from "../src/api/lib/po-current-department.ts";

const FC_KEY = "SO-2611-001::5547::BO315-2::FAB_CUT";

// Minimal fake: answers the statements refreshCurrentDepartment sends. A card read
// names every order it covers in one IN list, a write in [order, department] pairs.
// Sibling rows are what the sibling SELECT returns (the SQL filter itself runs
// on the real database, not here).
function fakeDb({ cards, siblingIds }) {
  const writes = [];
  const siblingBinds = [];
  return {
    writes,
    siblingBinds,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async all() {
              if (sql.includes("FROM job_cards WHERE productionOrderId")) return { results: args.flatMap((id) => (cards[id] ?? []).map((card) => ({ productionOrderId: id, ...card }))) };
              if (sql.includes("JOIN production_orders a")) {
                siblingBinds.push(args);
                return { results: siblingIds.map((id) => ({ id })) };
              }
              throw new Error(`unexpected SQL ${sql}`);
            },
            async run() {
              const [, ...pairs] = args;
              for (let i = 0; i < pairs.length; i += 2) writes.push({ id: pairs[i], dept: pairs[i + 1] });
              return { meta: { changes: 1 } };
            },
          };
        },
      };
    },
  };
}

const sew = (status) => ({ departmentCode: "FAB_SEW", status, wipKey: "x::SOFA_BASE" });
const pack = { departmentCode: "PACKING", status: "WAITING", wipKey: "x::SOFA_BASE" };

test("frontier is the earliest unfinished department; PACKING once all are done", () => {
  assert.equal(frontierDept([pack, sew("WAITING"), { departmentCode: "FAB_CUT", status: "COMPLETED" }]), "FAB_SEW");
  assert.equal(frontierDept([{ departmentCode: "FAB_CUT", status: "COMPLETED" }, { departmentCode: "PACKING", status: "TRANSFERRED" }]), "PACKING");
});

test("completed merged FAB_CUT on the anchor moves every sibling to its own frontier", async () => {
  const db = fakeDb({
    cards: {
      "po-01": [{ departmentCode: "FAB_CUT", status: "COMPLETED", wipKey: FC_KEY }, sew("WAITING"), pack],
      "po-02": [sew("WAITING"), pack],
      "po-03": [sew("COMPLETED"), pack],
    },
    siblingIds: ["po-02", "po-03"],
  });
  assert.equal(await refreshCurrentDepartment(db, "po-01", "2026-12-09T08:00:00Z"), "FAB_SEW");
  assert.deepEqual(db.writes, [
    { id: "po-01", dept: "FAB_SEW" },
    { id: "po-02", dept: "FAB_SEW" },
    { id: "po-03", dept: "PACKING" },
  ]);
  assert.deepEqual(db.siblingBinds, [["po-01", "BO315-2", "5547"]]);
});

test("merged FAB_CUT not done yet: siblings are not written (they keep FAB_CUT from the builder)", async () => {
  const db = fakeDb({
    cards: { "po-01": [{ departmentCode: "FAB_CUT", status: "WAITING", wipKey: FC_KEY }, sew("WAITING")], "po-02": [sew("WAITING")] },
    siblingIds: ["po-02"],
  });
  await refreshCurrentDepartment(db, "po-01", "2026-12-09T08:00:00Z");
  assert.deepEqual(db.writes, [{ id: "po-01", dept: "FAB_CUT" }]);
  assert.equal(db.siblingBinds.length, 0);
});

test("an order with no FAB_CUT card writes only itself", async () => {
  const db = fakeDb({ cards: { "po-02": [sew("COMPLETED"), pack] }, siblingIds: ["never"] });
  await refreshCurrentDepartment(db, "po-02", "2026-12-09T08:00:00Z");
  assert.deepEqual(db.writes, [{ id: "po-02", dept: "PACKING" }]);
  assert.equal(db.siblingBinds.length, 0);
});
