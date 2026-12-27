// The lists of "New stock production order" are made by the database. They must be
// what the walk over every order and card (kept here) used to make.
import test from "node:test";
import assert from "node:assert/strict";
import { openPackDb } from "./_worker-pack-db.mjs";
import { hasSqlite } from "./_spare-wip-db.mjs";
import { loadHistoricalFgs, loadHistoricalWips } from "../src/api/lib/stock-item-history.ts";

const skip = hasSqlite ? { timeout: 240_000 } : { skip: "node:sqlite requires Node 22+" };
function dice(seed) {
  let s = seed;
  return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
}
const quote = (v) => (v === null ? "NULL" : typeof v === "number" ? v : `'${v}'`);
const PO = ["id", "po_no", "item_category", "product_code", "product_name", "size_code", "size_label", "fabric_code", "created_at", "org_id", "line_no", "quantity", "status"];
const JC = ["id", "production_order_id", "sequence", "wip_label", "wip_key", "wip_code", "wip_type", "org_id", "department_code", "status"];
const insert = (db, table, cols, rows) => db.raw.exec(`INSERT INTO ${table} (${cols.join(", ")}) VALUES ${rows.map((r) => `(${cols.map((c) => quote(r[c])).join(", ")})`).join(", ")}`);

function world(seed) {
  const roll = dice(seed);
  const pick = (list) => list[Math.floor(roll() * list.length)];
  const pos = [], cards = [];
  for (let i = 0; i < 120; i++) {
    const at = `2025-01-0${1 + Math.floor(roll() * 9)}`;
    const id = `po-${Math.floor(roll() * 1e6)}-${i}`;
    pos.push({
      id, po_no: `N-${i}`, item_category: pick(["SOFA", "BEDFRAME", null]), product_code: pick(["A", "B", "C", null]), product_name: pick(["alpha", "Beta", "ärm", "zeta", null]),
      size_code: pick(["Q", "K", null]), size_label: pick(["Queen", null]), fabric_code: pick(["F1", "F2", "", null]),
      // Every way the column was ever filled, several orders in the same second.
      created_at: pick([`${at}T03:00:00Z`, `${at}T03:00:00.000Z`, `${at}T03:00:00.500Z`, `${at} 03:00:00`]),
      org_id: roll() < 0.1 ? "other" : "hookka", line_no: 1, quantity: 1, status: "PENDING",
    });
    for (let k = 0; k < 5; k++) {
      cards.push({ id: `c-${Math.floor(roll() * 1e6)}-${i}-${k}`, production_order_id: id, sequence: Math.floor(roll() * 3), wip_label: pick(["Base", "base", "Arm (L)", "Back+Seat", "", null]), wip_key: pick(["k1", "", null]), wip_code: pick(["W1", "W2", null]), wip_type: pick(["ARM", null]), org_id: roll() < 0.05 ? "other" : "hookka", department_code: "FOAM", status: "WAITING" });
    }
  }
  return { pos, cards };
}
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** The walk production-orders.ts did, over rows read whole. */
function walk({ pos, cards }) {
  const wips = new Map(), fgs = new Map();
  const all = pos.filter((p) => p.org_id === "hookka").sort((a, b) => -cmp(a.created_at, b.created_at) || -cmp(a.id, b.id));
  const keep = (map, key, po, value) => {
    const prev = map.get(key);
    if (!prev || po.created_at > prev.lastSeen) map.set(key, value);
  };
  for (const po of all) {
    const order = { sourcePoId: po.id, sourcePoNo: po.po_no, itemCategory: po.item_category ?? "BEDFRAME", productCode: po.product_code ?? "", productName: po.product_name ?? "", sizeCode: po.size_code ?? "", sizeLabel: po.size_label ?? "", fabricCode: po.fabric_code ?? "", lastSeen: po.created_at };
    keep(fgs, `${order.productCode}::${order.sizeCode}::${order.fabricCode}`, po, order);
    const own = cards.filter((c) => c.production_order_id === po.id && c.org_id === "hookka").sort((a, b) => a.sequence - b.sequence || cmp(a.id, b.id));
    for (const c of own) {
      if (!c.wip_label) continue;
      keep(wips, `${c.wip_label}::${c.wip_key ?? ""}::${order.sizeCode}::${order.fabricCode}`, po, { wipLabel: c.wip_label, wipKey: c.wip_key ?? undefined, wipCode: c.wip_code ?? undefined, wipType: c.wip_type ?? undefined, sourceJcId: c.id, ...order });
    }
  }
  const list = (map, label) => [...map.values()].sort((a, b) => (a.lastSeen !== b.lastSeen ? (a.lastSeen > b.lastSeen ? -1 : 1) : a[label].localeCompare(b[label])));
  return { wips: list(wips, "wipLabel"), fgs: list(fgs, "productName") };
}
const plain = (v) => JSON.parse(JSON.stringify(v));

test("the items, the order each was last seen on and the order of the list are as before", skip, async () => {
  let items = 0;
  for (const seed of process.env.PG_TEST_URL ? [1, 2] : [1, 2, 3, 4, 5, 6, 7, 8]) {
    const w = world(seed);
    const db = openPackDb();
    insert(db, "production_orders", PO, w.pos);
    insert(db, "job_cards", JC, w.cards);
    const want = walk(w);
    items += want.wips.length + want.fgs.length;
    assert.deepEqual(plain(await loadHistoricalWips(db, "hookka")), plain(want.wips), `WIPs, seed ${seed}`);
    assert.deepEqual(plain(await loadHistoricalFgs(db, "hookka")), plain(want.fgs), `finished goods, seed ${seed}`);
  }
  assert.ok(items > 100, `only ${items} items compared`);
});

test("no order, card or scanned piece is loaded whole", skip, async () => {
  const db = openPackDb();
  const asked = [];
  const spy = { prepare: (sql) => (asked.push(sql), db.prepare(sql)) };
  assert.deepEqual(await loadHistoricalWips(spy, "hookka"), []);
  assert.deepEqual(await loadHistoricalFgs(spy, "hookka"), []);
  assert.equal(asked.length, 2, "one statement each");
  for (const sql of asked) assert.doesNotMatch(sql, /piece_pics|SELECT \* FROM (production_orders|job_cards)/);
});
