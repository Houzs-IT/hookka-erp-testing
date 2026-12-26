// The WIP list no longer reads every finished order and all its job cards. The
// expected values here come from the rules written out in plain JavaScript over
// invented ledgers, not from the module under test.
import test from "node:test";
import assert from "node:assert/strict";
import { hasSqlite, openDb } from "./_spare-wip-db.mjs";
import { loadWipRows } from "../src/api/routes/inventory-wip.ts";
import { keptFinishedWipSums, loadFinishedWipSums } from "../src/api/lib/wip-finished-orders.ts";
import { laborRateForDate } from "../src/lib/costing.ts";

const it = (name, fn) => test(name, { skip: !hasSqlite && "needs node:sqlite" }, fn);
const OPEN = ["PENDING", "IN_PROGRESS", "ON_HOLD"];
// The live table refuses an order with status TRANSFERRED; the code still allows for one.
const FINISHED = process.env.PG_TEST_URL ? ["COMPLETED"] : ["COMPLETED", "TRANSFERRED"];
const done = (s) => s === "COMPLETED" || s === "TRANSFERRED";
// On the real Postgres (npm run test:pg) every ledger is a database of its own.
const rounds = (n) => (process.env.PG_TEST_URL ? 4 : n);
const dayAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

/** One ledger: `orders` with their `cards`, and the codes in stock. */
function ledger() {
  const db = openDb();
  const put = (table, row) => {
    const e = Object.entries(row);
    db.raw.prepare(`INSERT INTO ${table} (${e.map(([k]) => k)}) VALUES (${e.map(() => "?")})`).run(...e.map(([, v]) => v ?? null));
  };
  const orders = [], cards = [], items = [], dead = new Set();
  let n = 0;
  return {
    db, orders, cards, items, dead,
    order(row) {
      const o = { id: `po${orders.length}`, po_no: `SO-${orders.length}-01`, status: "COMPLETED", quantity: 1, item_category: "SOFA", product_code: `P${orders.length}`, fabric_code: "F1", company_so_id: `SO-${orders.length}`, start_date: null, ...row };
      put("production_orders", o);
      orders.push(o);
      return o;
    },
    card(o, department_code, sequence, wip_label, row = {}) {
      const c = { id: `jc${String(n++).padStart(6, "0")}`, production_order_id: o.id, department_code, sequence, wip_label, status: "COMPLETED", completed_date: dayAgo(10), wip_key: "BASE", branch_key: "B", wip_type: "SOFA_BASE", wip_qty: 1, production_time_minutes: 10, ...row };
      put("job_cards", c);
      cards.push(c);
      return c;
    },
    stock(code, stock_qty, row = {}) {
      const w = { id: `w${items.length}`, code, type: "", related_product: "R", dept_status: "", stock_qty, status: "X", ...row };
      put("wip_items", w);
      items.push(w);
    },
    deadStock(o, out = null) {
      put("dead_stock_orders", { po_id: o.id, org_id: "hookka", product_code: "P", in_use: 0, in_adjustment_id: "a", out_adjustment_id: out, created_at: "2026-01-01" });
      if (!out) dead.add(o.id);
    },
    rows: async () => new Map((await loadWipRows(db, "hookka")).map((r) => [r.wipCode, r])),
  };
}

/** The minutes put into one piece up to this card. */
function minutesUpTo(card, cards) {
  if (card.department_code === "FOAM_CUTTING") return card.production_time_minutes;
  const same = cards.filter((c) => c.production_order_id === card.production_order_id && (c.wip_key || "FG") === (card.wip_key || "FG") && (c.branch_key || "") === (card.branch_key || ""));
  // Foam stands after the webbing of its own branch, where the BOM has it.
  const place = (c) => {
    const webbing = Math.max(...same.filter((w) => w.department_code === "WEBBING" && w.branch_key && (w.wip_key || "") === (c.wip_key || "")).map((w) => w.sequence));
    const after = { FOAM_CUTTING: 0.4, FOAM: 0.5 }[c.department_code];
    return after && c.sequence < webbing ? webbing + after : c.sequence;
  };
  return same.filter((c) => done(c.status) && place(c) <= place(card)).reduce((sum, c) => sum + c.production_time_minutes, 0);
}

function expected(l, code) {
  const orderOf = (c) => l.orders.find((o) => o.id === c.production_order_id);
  const of = (statuses) => l.cards.filter((c) => c.wip_label === code && statuses.includes(orderOf(c).status));
  const all = [...of(OPEN), ...of(FINISHED).filter((c) => !l.dead.has(c.production_order_id))];
  const made = all.filter((c) => done(c.status));
  const pieces = (c) => c.wip_qty || orderOf(c).quantity || 0;
  const day = (c) => c.completed_date || orderOf(c).start_date || dayAgo(0);
  const first = [...made].sort((a, b) => (day(a) < day(b) ? -1 : day(a) > day(b) ? 1 : all.indexOf(a) - all.indexOf(b)))[0];
  return {
    value: laborRateForDate(new Date()) * made.reduce((sum, c) => sum + minutesUpTo(c, l.cards) * pieces(c), 0),
    isAllSofa: made.length > 0 && made.every((c) => orderOf(c).item_category === "SOFA"),
    inPairs: all.length > 0 && all.every((c) => (c.wip_type || "").toUpperCase() === "DIVAN" && c.wip_qty === 2 * (orderOf(c).quantity || 1)),
    completedBy: first?.department_code ?? "",
    relatedProduct: (all[0] && orderOf(all[0]).product_code) || "R",
    category: (all[0] && orderOf(all[0]).item_category) || "ACCESSORY",
  };
}

it("every figure of a row is the one its open and finished orders' cards give", async () => {
  let seed = 7;
  const pick = (a) => a[(seed = (seed * 48271) % 2147483647) % a.length];
  let onlyFinished = 0;
  for (let round = 0; round < rounds(40); round++) {
    const l = ledger();
    const codes = new Set(["No card has this"]);
    for (let i = 0; i < 12; i++) {
      const bed = pick([true, false]);
      const o = l.order({ status: pick([...OPEN, ...FINISHED, "COMPLETED", "COMPLETED", "COMPLETED", "CANCELLED"]), quantity: pick([1, 1, 2, 0]), item_category: bed ? "BEDFRAME" : "SOFA", start_date: pick([null, dayAgo(60 + i)]) });
      if (pick([1, 2, 3, 4, 5, 6, 7, 8]) === 1) l.deadStock(o, pick([null, null, "out"]));
      const part = bed ? "DIVAN" : "SOFA_BASE";
      const [wip_key, branch_key] = [pick([part, part, "", null]), pick(["B", "B", "", null])];
      const line = pick([["WOOD_CUT", "FRAMING", "WEBBING", "FOAM_CUTTING", "FOAM"], ["FOAM_CUTTING", "FOAM", "WOOD_CUT", "FRAMING", "WEBBING"]]);
      line.forEach((dept, s) => {
        const code = `${part} ${dept}${pick(["", "", " tall"])}`;
        codes.add(code);
        l.card(o, dept, s + 1, code, { wip_key, branch_key, wip_type: part, wip_qty: bed ? 2 * (o.quantity || 1) : pick([1, 2, 0, null]), status: pick(["COMPLETED", "COMPLETED", "TRANSFERRED", "WAITING"]), completed_date: pick([null, "", dayAgo(1 + ((i * 7 + s) % 50))]), production_time_minutes: pick([0, 5, 12]) });
      });
    }
    for (const code of codes) l.stock(code, pick([1, 3, 8]), { dept_status: pick(["", null, "FRAMING"]) });
    const rows = await l.rows();
    for (const item of l.items) {
      const row = rows.get(item.code);
      const want = expected(l, item.code);
      const at = `round ${round}, ${item.code}`;
      assert.ok(Math.abs(row.estTotalValueSen - want.value) < 1e-6, `${at}: value ${row.estTotalValueSen}, should be ${want.value}`);
      assert.ok(Math.abs(row.estUnitCostSen - want.value / item.stock_qty) < 1e-6, `${at}: unit cost`);
      assert.deepEqual(
        { isAllSofa: row.isAllSofa, inPairs: row.inPairs, completedBy: row.completedBy, relatedProduct: row.relatedProduct, category: row.category },
        { isAllSofa: want.isAllSofa, inPairs: want.inPairs, completedBy: item.dept_status || want.completedBy, relatedProduct: want.relatedProduct, category: want.category },
        at,
      );
      if (row.sources.length === 0 && want.value > 0) onlyFinished++;
    }
  }
  assert.ok(onlyFinished > rounds(40) / 2, "codes only finished orders have were compared too");
});

it("opening the list does not read the finished orders one by one", async () => {
  const read = async (finished, negative) => {
    const l = ledger();
    const open = l.order({ status: "IN_PROGRESS" });
    l.card(open, "FOAM", 1, "Foam");
    for (let i = 0; i < finished; i++) {
      const o = l.order({});
      l.card(o, "FOAM", 1, "Foam");
      l.card(o, "UPHOLSTERY", 2, "Base", { branch_key: "" });
    }
    const short = l.order({});
    l.card(short, "WEBBING", 1, "Short", { status: "WAITING" });
    l.card(short, "UPHOLSTERY", 2, "Base", { branch_key: "" });
    l.stock("Foam", 1);
    l.stock("Short", negative ? -1 : 1);
    let rows = 0;
    const counted = (s) => ({ ...s, bind: (...a) => counted(s.bind(...a)), all: async () => { const r = await s.all(); rows += r.results.length; return r; } });
    const list = await loadWipRows({ ...l.db, prepare: (sql) => counted(l.db.prepare(sql)) }, "hookka");
    assert.equal(list.length, 2);
    return rows;
  };
  assert.equal(await read(3, false), await read(60, false));
  assert.equal(await read(3, true), await read(60, true));
  assert.equal((await read(3, true)) - (await read(3, false)), 2, "a negative code adds its own order's cards only");
});

/** A request on a server with a key-value store of its own. */
function request() {
  const kept = new Map();
  const later = [];
  return {
    env: { SESSION_CACHE: { get: async (k) => (kept.has(k) ? JSON.parse(kept.get(k)) : null), put: async (k, v) => { kept.set(k, v); } } },
    executionCtx: { waitUntil: (p) => { later.push(p); } },
    settled: () => Promise.all(later.splice(0)),
    makeOld() { for (const [k, v] of kept) kept.set(k, JSON.stringify({ ...JSON.parse(v), soft: 0 })); },
  };
}

it("the kept sums give the same rows, also after orders finished and codes came into stock", async () => {
  let seed = 11;
  const pick = (a) => a[(seed = (seed * 48271) % 2147483647) % a.length];
  let changed = 0;
  for (let round = 0; round < rounds(25); round++) {
    const l = ledger();
    const code = (i) => `Foam ${i}`;
    const finish = (days) => {
      const completed_date = pick(days);
      const o = l.order({ completed_date, quantity: pick([1, 2]), item_category: pick(["SOFA", "BEDFRAME"]) });
      l.card(o, "FOAM", 1, code(pick([0, 1, 2, 3, 4, 5])), { wip_type: pick(["DIVAN", "SOFA_BASE"]), wip_qty: pick([1, 2, 4]), completed_date: pick([completed_date, dayAgo(40), null]), production_time_minutes: pick([3, 7]) });
      l.card(o, "UPHOLSTERY", 2, "Base", { branch_key: "" });
    };
    for (let i = 0; i < 12; i++) finish([null, "", dayAgo(0), dayAgo(2), dayAgo(5), dayAgo(30)]);
    for (let i = 0; i < 4; i++) l.stock(code(i), pick([1, 2, -1]), { dept_status: pick(["", "FOAM"]) });
    const c = request();
    const kept = () => loadWipRows(l.db, "hookka", (codes) => keptFinishedWipSums(c, l.db, "hookka", codes));
    assert.deepEqual(await kept(), await loadWipRows(l.db, "hookka"), `round ${round}: first open`);
    await c.settled();
    const before = JSON.stringify(await kept());
    for (let i = 0; i < 3; i++) finish([dayAgo(0), dayAgo(1)]);
    l.stock(code(4), 1);
    l.stock(code(5), 2);
    if (round % 2) c.makeOld();
    const after = await kept();
    assert.deepEqual(after, await loadWipRows(l.db, "hookka"), `round ${round}: later`);
    if (JSON.stringify(after) !== before) changed++;
    await c.settled();
    assert.deepEqual(await kept(), await loadWipRows(l.db, "hookka"), `round ${round}: worked out again`);
  }
  assert.ok(changed > rounds(25) / 2);
});

it("the orders finished long ago are added up once, not on every open", async (t) => {
  const l = ledger();
  for (let i = 0; i < 5; i++) l.card(l.order({ completed_date: dayAgo(20) }), "FOAM", 1, "Foam");
  l.stock("Foam", 1);
  const c = request();
  const asked = [];
  const db = { ...l.db, prepare: (sql) => { asked.push(sql); return l.db.prepare(sql); } };
  const open = async () => {
    asked.length = 0;
    const [row] = await loadWipRows(db, "hookka", (codes) => keptFinishedWipSums(c, db, "hookka", codes));
    await c.settled();
    assert.equal(row.isAllSofa, true);
    return asked.filter((sql) => sql.includes("COALESCE(po.completed_date, '') < ?")).length;
  };
  assert.equal(await open(), 1);
  assert.equal(await open(), 0);
  c.makeOld();
  const later = Date.now() + 120_000; // a server works a copy out again at most once a minute (kv-cache.ts)
  t.mock.method(Date, "now", () => later);
  assert.equal(await open(), 1, "an old copy is answered at once and worked out again behind");
  l.stock("Never in stock before", 1);
  assert.equal((await loadWipRows(db, "hookka", (codes) => keptFinishedWipSums(c, db, "hookka", codes))).length, 2);
});

it("a negative code names the finished orders that used the piece", async () => {
  const l = ledger();
  // Webbing never finished; the upholstery of the same part took it.
  const skipped = l.order({ fabric_code: "F9" });
  l.card(skipped, "WEBBING", 1, "Base (Webbing)", { status: "WAITING", wip_qty: 2 });
  l.card(skipped, "FOAM", 2, "Base (Foam)", { status: "WAITING" });
  const uph = l.card(skipped, "UPHOLSTERY", 3, "Base", { branch_key: "" });
  // One cut for the sofa set: the sewing of another order of the set took it,
  // whatever that order makes. Another fabric or sales order did not.
  const cut = l.order({ company_so_id: "SO-SET", status: "IN_PROGRESS" });
  l.card(cut, "FAB_CUT", 1, "Set F1 (FC)", { status: "WAITING" });
  const sew = (row, status = "COMPLETED") => l.card(l.order({ company_so_id: "SO-SET", ...row }), "FAB_SEW", 2, "Sewn", { status });
  const takers = [sew({}), sew({ item_category: "ACCESSORY" }), sew({ status: "IN_PROGRESS" })];
  sew({ fabric_code: "F2" });
  sew({ company_so_id: "SO-OTHER" });
  sew({ status: "CANCELLED" });
  sew({}, "WAITING");
  const shelf = l.order({ company_so_id: "SO-SET" });
  l.card(shelf, "FAB_SEW", 2, "Sewn");
  l.deadStock(shelf);
  l.stock("Base (Webbing)", -2);
  l.stock("Set F1 (FC)", -1);
  const rows = await l.rows();
  assert.deepEqual(rows.get("Base (Webbing)").sources.map((s) => [s.poCode, s.jobCardId, s.quantity, s.fabricCode]), [[skipped.po_no, uph.id, 2, "F9"]]);
  assert.deepEqual(rows.get("Set F1 (FC)").sources.map((s) => s.jobCardId).sort(), takers.map((c) => c.id).sort());
  assert.equal(rows.get("Set F1 (FC)").isAllSofa, false);
  assert.equal(rows.get("Base (Webbing)").estTotalValueSen, 0);
  assert.equal(rows.get("Base (Webbing)").completedBy, "PENDING");
});

it("figures that come back as text are numbers, as Postgres sends its sums", async () => {
  const row = { code: "A", cards: "3", doneCards: "2", doneSofaCards: "0", doneMinutes: "45", notInPairs: "0", seedId: "jc1", seedProductCode: "P", seedItemCategory: null, seedWipType: null, oldestDay: null, oldestDepartmentCode: null };
  const stmt = { bind: () => stmt, all: async () => ({ results: [row] }) };
  assert.deepEqual(await loadFinishedWipSums({ prepare: () => stmt }, "hookka"), new Map([["A", {
    cards: 3, doneCards: 2, doneSofaCards: 0, doneMinutes: 45, notInPairs: 0,
    seed: { cardId: "jc1", productCode: "P", itemCategory: null, wipType: null }, oldestDone: null,
  }]]));
});
