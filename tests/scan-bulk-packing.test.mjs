// A list of Packing stickers ("Scan many") is saved together and its orders are
// finished together (src/api/lib/scan-bulk.ts). Every table must hold what one
// sticker after another leaves behind, and the trips must not grow per sticker.
import test from "node:test";
import assert from "node:assert/strict";
import { hasSqlite } from "./_spare-wip-db.mjs";
import { all, order, T1 } from "./_work-order-db.mjs";
import { onShift, openPackDb, packApp, today } from "./_worker-pack-db.mjs";
import { ensureDeadStockTable } from "../src/api/lib/dead-stock-marks.ts";

const SOFA = { code: "5531-2A(LHF)", size: "28" };
const PILLOW = { code: "5543-LONG PILLOW" };
const YESTERDAY = new Date(Date.parse(`${today()}T00:00:00Z`) - 86400e3).toISOString().slice(0, 10);

function factory() {
  const db = openPackDb();
  db.raw.exec("INSERT INTO rack_locations (id, rack, position) VALUES ('floor', 'Floor', '1')");
  db.raw.exec("INSERT INTO raw_materials (id, item_code, description, item_group, base_uom, balance_qty, status, is_active) VALUES ('rm9', 'STUFF', 'Stuff', 'S.FIBRE', 'KG', 90000, 'ACTIVE', 1)");
  db.raw.exec("INSERT INTO rm_batches (id, rm_id, source, received_date, original_qty, remaining_qty, unit_cost_sen, created_at) VALUES ('b9', 'rm9', 'OPENING', '2026-01-02', 80000, 80000, 50, '')");
  // Every step takes a material of its own.
  for (const { id, w } of all(db, "SELECT id, wip_components AS w FROM bom_templates WHERE product_code IN (?, ?)", SOFA.code, PILLOW.code)) {
    const tree = JSON.parse(w);
    const walk = (n) => {
      if (n.processes.length) n.materials = [{ code: "STUFF", name: "Stuff", inventoryCode: "STUFF", qty: 1 }];
      n.children.forEach(walk);
    };
    tree.forEach(walk);
    db.raw.prepare("UPDATE bom_templates SET wip_components = ? WHERE id = ?").run(JSON.stringify(tree), id);
  }
  onShift(db, "w1", "PACKING");
  return db;
}

/** Everything on the order was finished yesterday, but the cards of these departments. */
async function doneBut(db, id, items, open = ["PACKING"]) {
  const pos = await order(db, id, "2027-01-01", [].concat(items));
  for (const po of pos) {
    db.raw.prepare(`UPDATE job_cards SET status = 'COMPLETED', completed_date = ? WHERE production_order_id = ? AND department_code NOT IN (${open.map(() => "?").join(", ")})`).run(YESTERDAY, po, ...open);
    // Minutes on the cards still to do, so their labour is posted.
    db.raw.prepare("UPDATE job_cards SET est_minutes = 30, production_time_minutes = 30 WHERE production_order_id = ? AND status <> 'COMPLETED'").run(po);
  }
  return pos;
}

const stickersOf = (db, pos) => pos.flatMap((po) =>
  all(db, "SELECT id FROM job_cards WHERE production_order_id = ? AND department_code = 'PACKING' ORDER BY id", po)
    .map((r, i) => ({ key: `${po}/${i}`, poId: po, route: "scan-complete", body: { jobCardId: r.id } })));

/** The list is saved together; `oneByOne` refuses that, so each sticker goes alone. */
async function send(db, stickers, oneByOne = false) {
  let together = 0;
  const batch = db.batch;
  db.batch = async (l) => {
    if (l.some((s) => /UPDATE job_cards SET sequence = sequence WHERE id IN/.test(s.text ?? ""))) {
      if (oneByOne) throw new Error("not together");
      together++;
    }
    return batch(l);
  };
  const res = await packApp(db)("POST", "/api/worker/work-order/complete", { stickers }, T1);
  db.batch = batch;
  assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 1500));
  return { data: res.body.data.map((a) => ({ ...a, already: !!a.already, pending: !!a.pending })), together };
}

// Made up on the way: ids, the random tail of a lot number, clock times. The pack
// version of a worker only counts how often their pages were marked old.
const MADE_UP = /(^|_)(id|at|seq|ts|no|serial)$|^(id|payload|short_code|unit_serial)$/;
function picture(db) {
  const pos = new Map(all(db, "SELECT id, po_no FROM production_orders").map((p) => [p.id, p.po_no]));
  const cards = new Map(all(db, "SELECT id, production_order_id AS p, wip_key, department_code AS d FROM job_cards").map((x) => [x.id, `${pos.get(x.p)}/${x.wip_key}/${x.d}`]));
  const named = (v) => v.replace(/(?:pord|jc)-[\w-]+/g, (id) => cards.get(id) ?? pos.get(id) ?? id);
  const tables = all(db, "SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => r.name)
    .filter((n) => n !== "worker_tokens" && n !== "worker_pack_version" && !n.startsWith("sqlite_") && !n.startsWith("hk_"));
  return Object.fromEntries(tables.sort().map((name) => [name, all(db, `SELECT * FROM "${name}"`).map((r) => JSON.stringify(
    Object.fromEntries(Object.entries(r).map(([k, v]) => {
      // Row numbers follow the order of writing, which means nothing.
      if (v instanceof Date || ((k === "id" || k === "seq") && v !== null)) return [k, "set"];
      if (typeof v !== "string") return [k, v];
      const n = named(v).replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?|\d{4}-\d\d-\d\d \d\d:\d\d:[\d.+]+/g, "time")
        .replace(/FGB-\d{6}-\d\d-\w{6}/g, "lot").replace(/(?:[a-z]+[-_])?[0-9a-f]{8}-[0-9a-f-]{4,27}/g, "uuid");
      return [k, MADE_UP.test(k) && n === v ? (v === "" ? "" : "set") : n];
    })),
  )).sort()]));
}

/** `set` makes the factory and answers the list. */
async function bothWays(set) {
  const run = async (oneByOne) => {
    const db = factory();
    const stickers = await set(db);
    const { data, together } = await send(db, stickers, oneByOne);
    assert.equal(together > 0, !oneByOne, "the two runs really went different ways");
    const after = picture(db);
    // The same list again: nothing is counted twice.
    await send(db, stickers, oneByOne);
    const again = picture(db);
    for (const t of ["job_cards", "cost_ledger", "fg_units", "fg_batches", "rm_batches", "raw_materials", "rack_items"]) {
      assert.deepEqual(again[t]?.length, after[t]?.length, `${t} after the second send`);
    }
    // Keys carry the order's id, which differs between two factories.
    const answers = data.map((a, i) => ({ ...a, key: i }));
    return { db, after, answers };
  };
  const slow = await run(true);
  const fast = await run(false);
  assert.deepEqual(fast.answers, slow.answers);
  assert.deepEqual(Object.keys(fast.after), Object.keys(slow.after));
  for (const name of Object.keys(slow.after)) assert.deepEqual(fast.after[name], slow.after[name], name);
  return fast;
}

const t = (name, fn) => test(name, { skip: !hasSqlite && "needs node:sqlite" }, fn);
const statusOf = (db) => all(db, "SELECT status FROM production_orders ORDER BY po_no").map((r) => r.status);

t("Packing stickers together or one by one: goods, labour, material, Floor, sales order", async () => {
  const { after, db, answers } = await bothWays(async (db) => {
    const pos = [];
    for (let i = 1; i <= 3; i++) pos.push(...(await doneBut(db, `o${i}`, SOFA)));
    pos.push(...(await doneBut(db, "o4", [SOFA, SOFA])));
    return stickersOf(db, pos);
  });
  assert.ok(answers.every((a) => a.ok), JSON.stringify(answers));
  assert.deepEqual(statusOf(db), Array(5).fill("COMPLETED"));
  assert.deepEqual(all(db, "SELECT DISTINCT status FROM sales_orders").map((r) => r.status), ["READY_TO_SHIP"]);
  for (const name of ["fg_units", "fg_batches", "rack_items", "cost_ledger", "job_card_events", "rm_consume_marks", "labor_post_marks"]) assert.ok(after[name].length, name);
});

t("Fibre finished with Packing, a refused sticker, held and dead stock orders, a sticker sent twice", async () => {
  const { db, answers } = await bothWays(async (db) => {
    const [fibre] = await doneBut(db, "o1", SOFA, ["FIBRE", "PACKING"]);
    const [blocked] = await doneBut(db, "o2", SOFA);
    db.raw.prepare("UPDATE job_cards SET status = 'BLOCKED' WHERE production_order_id = ? AND department_code = 'PACKING'").run(blocked);
    const [held] = await doneBut(db, "o3", SOFA);
    const [dead] = await doneBut(db, "o4", SOFA);
    const [plain] = await doneBut(db, "o5", SOFA);
    db.raw.prepare("UPDATE production_orders SET status = 'ON_HOLD' WHERE id = ?").run(held);
    await ensureDeadStockTable(db);
    db.raw.prepare("INSERT INTO dead_stock_orders (po_id, org_id, product_code, in_use, in_adjustment_id, created_at) VALUES (?, 'hookka', ?, 1, 'adj1', '2026-01-01')").run(dead, SOFA.code);
    const list = stickersOf(db, [fibre, blocked, held, dead, plain]);
    return [...list, list.at(-1)];
  });
  assert.deepEqual(answers.map((a) => a.ok), [true, false, false, true, true], JSON.stringify(answers));
  assert.ok(answers[1].error && answers[2].error, "each refusal says why");
  assert.equal(all(db, "SELECT COUNT(*) AS n FROM job_cards WHERE department_code = 'FIBRE' AND status = 'COMPLETED'")[0].n, 5);
});

t("a carton of pillows in the list is packed as alone", async () => {
  const { answers, db } = await bothWays(async (db) => {
    const pos = await doneBut(db, "o1", [SOFA, PILLOW, PILLOW]);
    const other = await doneBut(db, "o2", SOFA);
    return stickersOf(db, [pos[0], pos[1], ...other]);
  });
  assert.ok(answers.every((a) => a.ok), JSON.stringify(answers));
  assert.deepEqual(statusOf(db), Array(4).fill("COMPLETED"));
});

t("10 Packing stickers cost about what one costs", async () => {
  const cost = async (n) => {
    const db = factory();
    const pos = [];
    for (let i = 1; i <= n; i++) pos.push(...(await doneBut(db, `o${i}`, SOFA)));
    const stickers = stickersOf(db, pos);
    let trips = 0;
    const batch = db.batch;
    const prepare = db.prepare;
    db.batch = (l) => { trips += l.length; return batch(l); };
    db.prepare = (sql) => {
      const st = prepare(sql);
      const bind = st.bind.bind(st);
      st.bind = (...a) => {
        const bound = bind(...a);
        for (const m of ["run", "all", "first"]) { const f = bound[m].bind(bound); bound[m] = (...x) => { trips++; return f(...x); }; }
        return bound;
      };
      return st;
    };
    const res = await packApp(db)("POST", "/api/worker/work-order/complete", { stickers }, T1);
    assert.ok(res.body.data.every((a) => a.ok), JSON.stringify(res.body).slice(0, 800));
    return trips;
  };
  const [one, ten] = [await cost(1), await cost(10)];
  assert.ok(ten <= one * 1.5, `${ten} for ten, ${one} for one`);
});

t("orders that could not be finished together are finished by each sticker's own scan", async () => {
  const db = factory();
  const pos = [];
  for (let i = 1; i <= 2; i++) pos.push(...(await doneBut(db, `o${i}`, SOFA)));
  const prepare = db.prepare;
  let refused = 0;
  db.prepare = (sql) => {
    // The one write that settles many orders at once.
    if (/UPDATE production_orders SET status = \?, progress = \?, completedDate = \?, currentDepartment/.test(sql)) {
      refused++;
      throw new Error("not now");
    }
    return prepare(sql);
  };
  const { data } = await send(db, stickersOf(db, pos));
  assert.equal(refused, 3, "tried three times");
  assert.ok(data.every((a) => a.ok), JSON.stringify(data));
  assert.deepEqual(statusOf(db), ["COMPLETED", "COMPLETED"]);
  assert.equal(all(db, "SELECT COUNT(*) AS n FROM fg_batches")[0].n, 2);
  assert.deepEqual(all(db, "SELECT DISTINCT status FROM sales_orders").map((r) => r.status), ["READY_TO_SHIP"]);
});
