// The WIP list reads, of a finished order behind negative stock, only the parts
// that have the code. The rows must be those the whole order's cards give.
import test from "node:test";
import assert from "node:assert/strict";
import { hasSqlite, openDb } from "./_spare-wip-db.mjs";
import { loadWipRows } from "../src/api/routes/inventory-wip.ts";
import { freshReads } from "../src/api/lib/db-reads.ts";

const it = (name, fn) => test(name, { skip: !hasSqlite && "needs node:sqlite" }, fn);
const rounds = (n) => (process.env.PG_TEST_URL ? 4 : n);

function ledger() {
  const db = openDb();
  const put = (table, row) => {
    const e = Object.entries(row);
    db.raw.prepare(`INSERT INTO ${table} (${e.map(([k]) => k)}) VALUES (${e.map(() => "?")})`).run(...e.map(([, v]) => v ?? null));
  };
  let orders = 0, cards = 0, items = 0;
  return {
    db,
    order(row) {
      const id = `po${orders++}`;
      put("production_orders", { id, po_no: `SO-${orders}-01`, status: "COMPLETED", quantity: 1, item_category: "SOFA", product_code: `P${orders}`, fabric_code: "F1", company_so_id: `SO-${orders}`, ...row });
      return id;
    },
    card(production_order_id, department_code, sequence, wip_label, row = {}) {
      put("job_cards", { id: `jc${String(cards++).padStart(5, "0")}`, production_order_id, department_code, sequence, wip_label, status: "COMPLETED", completed_date: "2026-03-02", wip_key: "BASE", branch_key: "B", wip_type: "SOFA_BASE", wip_qty: 1, production_time_minutes: 10, ...row });
    },
    stock(code, stock_qty) {
      put("wip_items", { id: `w${items++}`, code, type: "", related_product: "R", dept_status: "", stock_qty, status: "X" });
    },
  };
}

// The statement as it was: every card of such an order.
const PARTS_ONLY = /AND \(jc\.department_code = 'FAB_SEW'\s+OR \(w\.whole = 1 AND [^\n]*\)\)\)/;
function wholeOrders(db, seen) {
  return {
    ...db,
    prepare: (sql) => {
      if (PARTS_ONLY.test(sql)) seen.times++;
      return db.prepare(sql.replace(PARTS_ONLY, "AND (w.whole = 1 OR jc.department_code = 'FAB_SEW')"));
    },
  };
}

/** Every answer the database gave, in rows. */
function counting(db, seen) {
  const wrap = (s) => ({ ...s, bind: (...a) => wrap(s.bind(...a)), all: async () => { const r = await s.all(); seen.rows += r.results.length; return r; } });
  return { ...db, prepare: (sql) => wrap(db.prepare(sql)) };
}

it("negative rows are the same as with every card of their orders", async () => {
  let seed = 5;
  const pick = (a) => a[(seed = (seed * 48271) % 2147483647) % a.length];
  const fewer = { rows: 0 }, all = { rows: 0 };
  let withSources = 0;
  for (let round = 0; round < rounds(40); round++) {
    const l = ledger();
    const codes = new Set();
    for (let i = 0; i < 14; i++) {
      const bed = pick([true, false]);
      const set = pick([1, 2, 3]);
      const o = l.order({ status: pick(["COMPLETED", "COMPLETED", "COMPLETED", "IN_PROGRESS"]), item_category: bed ? "BEDFRAME" : "SOFA", company_so_id: pick([`SO-${set}`, `SO-${set}`, "", null]), fabric_code: pick(["F1", "F2", null]) });
      const cut = `Cut ${pick([1, 2])} (FC)`;
      if (pick([true, false])) {
        codes.add(cut);
        l.card(o, "FAB_CUT", 1, cut, { wip_key: pick(["FAB", "BASE", null]), branch_key: "" });
      }
      for (const part of bed ? ["DIVAN", "HEADBOARD"] : ["BASE", "ARM", ""]) {
        const wip_key = pick([part, part, part, null]);
        const branch_key = pick(["B", "B", "", null]);
        pick([["FAB_SEW", "FOAM_CUTTING", "FOAM", "WEBBING", "UPHOLSTERY"], ["WOOD_CUT", "FRAMING", "WEBBING", "FOAM_CUTTING", "FOAM", "UPHOLSTERY"]]).forEach((dept, s) => {
          const code = `${part} ${dept}${pick(["", " tall"])}`;
          codes.add(code);
          l.card(o, dept, s + 1, code, { wip_key, branch_key: dept === "UPHOLSTERY" ? "" : branch_key, status: pick(["COMPLETED", "COMPLETED", "WAITING"]), wip_qty: pick([1, 2, null]) });
        });
      }
    }
    for (const code of codes) l.stock(code, pick([-2, -1, 1, 3, -1, 2, 2, 2]));
    await loadWipRows(l.db, "hookka"); // the first read of a database also looks at its tables
    const seen = { times: 0 };
    const now = await loadWipRows(counting(l.db, fewer), "hookka");
    const before = await loadWipRows(wholeOrders(counting(l.db, all), seen), "hookka");
    assert.equal(seen.times, 1, "the old statement was really asked");
    assert.deepEqual(now, before, `round ${round}`);
    withSources += now.filter((r) => r.totalQty < 0 && r.sources.length > 0).length;
  }
  assert.ok(withSources > rounds(40), "stubs with orders behind them were compared");
  assert.ok(fewer.rows < all.rows, `fewer rows: ${fewer.rows} of ${all.rows}`);
});

it("the ledger, the spare pieces and the open orders are asked for in one trip", async () => {
  const l = ledger();
  const open = l.order({ status: "IN_PROGRESS" });
  l.card(open, "FOAM", 1, "Foam");
  l.stock("Foam", 1);
  const short = l.order({});
  l.card(short, "WEBBING", 1, "Short", { status: "WAITING" });
  l.card(short, "UPHOLSTERY", 2, "Base", { branch_key: "" });
  l.stock("Short", -1);
  await loadWipRows(l.db, "hookka"); // the tables are made
  const trips = [];
  const db = { ...l.db, prepare: (sql) => l.db.prepare(sql), batch: (stmts) => { trips.push(stmts.length); return l.db.batch(stmts); } };
  const rows = await loadWipRows(freshReads(db), "hookka");
  assert.equal(rows.length, 2);
  assert.equal(trips[0], 4, "spare pieces, ledger, orders, cards");
  assert.equal(trips.reduce((a, b) => a + b, 0), 6, "six questions in all");
  assert.equal(trips.length, 2);
});
