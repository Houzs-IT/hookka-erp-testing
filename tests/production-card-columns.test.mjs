// BUG-2027-01-01-190653: the production lists and the worker's pages read whole rows of
// job_cards, and every save on a sheet counted all pieces and read all BOMs again. They
// name their columns now; here the answers are compared with those of the whole rows.
// Runs on SQLite, and on real Postgres in `npm run test:pg`.
import test from "node:test";
import assert from "node:assert/strict";
import {
  fetchFilteredPOs, fetchFreshMinimalPO, fetchMinimalPOBatches, fetchPaginatedPOs, fetchPOBatches, rowsToPOsBatch, rowToMinimalPO, rowToPO,
} from "../src/api/routes/production-orders/_helpers.ts";
import { cardColumns } from "../src/api/routes/production-orders/card-columns.ts";
import { finishedBetween, loadOwnCards, openOrFinishedOn } from "../src/api/lib/worker-own-cards.ts";
import { needsSqlite, sqliteD1 } from "./_sqlite-d1.mjs";

const DEPTS = ["FAB_CUT", "FAB_SEW", "UPHOLSTERY", "PACKING"];
const CARD = `id TEXT, productionOrderId TEXT, departmentId TEXT, departmentCode TEXT, departmentName TEXT, sequence INTEGER, status TEXT, dueDate TEXT,
  wipKey TEXT, wipCode TEXT, wipType TEXT, wipLabel TEXT, wipQty INTEGER, prerequisiteMet INTEGER, pic1Id TEXT, pic1Name TEXT, pic2Id TEXT, pic2Name TEXT,
  completedDate TEXT, estMinutes INTEGER, actualMinutes INTEGER, category TEXT, productionTimeMinutes INTEGER, overdue TEXT, rackingNumber TEXT,
  branchKey TEXT, distributedAt TEXT, orgId TEXT`;
const ORDER = `id TEXT, poNo TEXT, salesOrderId TEXT, companySOId TEXT, consignmentOrderId TEXT, companyCOId TEXT, itemCategory TEXT, productCode TEXT, fabricCode TEXT,
  gapInches REAL, divanHeightInches REAL, legHeightInches REAL, sizeCode TEXT, sizeLabel TEXT, quantity INTEGER, status TEXT, completedDate TEXT, targetEndDate TEXT, created_at TEXT, specialOrder TEXT, lineNo INTEGER, orgId TEXT`;
const ddl = (late = ", distributed_by TEXT") => `
  CREATE TABLE production_orders (${ORDER}); CREATE TABLE production_orders_archive (${ORDER}, archivedAt TEXT);
  CREATE TABLE job_cards (${CARD}${late}); CREATE TABLE job_cards_archive (${CARD}${late}, archivedAt TEXT);
  CREATE TABLE piece_pics (id INTEGER PRIMARY KEY, orgId TEXT, jobCardId TEXT, pieceNo INTEGER, pic1Id TEXT, pic1Name TEXT, pic2Id TEXT, pic2Name TEXT, completedAt TEXT, lastScanAt TEXT, boundStickerKey TEXT);
  CREATE TABLE bom_templates (id TEXT, productCode TEXT, baseModel TEXT, versionStatus TEXT, wipComponents TEXT);`;

const bom = (qty) => JSON.stringify([{ wipType: "HEADBOARD", processes: [{ deptCode: "FAB_CUT" }], materials: [{ autoDetect: "FABRIC", qty }], children: [] }]);
const PEOPLE = ["w1", "w2", null, "", "w3", "w1"];

/** Open, finished, archived and another company's orders; every other card has empty columns. */
function world(late) {
  const w = sqliteD1(ddl(late));
  for (const [i, code] of ["BED-1", "SOFA-1", "SOFA-2", "UNUSED"].entries()) {
    w.insert("bom_templates", { id: `b${i}`, productCode: code, baseModel: code.startsWith("SOFA") ? "5530" : code, versionStatus: "ACTIVE", wipComponents: bom(1.37 + i) });
  }
  let n = 0;
  let piece = 0;
  const order = (id, over = {}, archived = false) => {
    const org = over.orgId ?? "hookka";
    const k = n++;
    const kept = archived ? { archivedAt: "2026-06-01" } : {};
    w.insert(`production_orders${archived ? "_archive" : ""}`, {
      id, orgId: org, poNo: `PO-${id}`, itemCategory: "BEDFRAME", productCode: "BED-1", fabricCode: "F1", quantity: 1 + (k % 2), status: "IN_PROGRESS",
      targetEndDate: "2026-12-30", created_at: `2026-12-01T00:00:${String(k).padStart(2, "0")}Z`, ...over, ...kept,
    });
    for (const [s, dept] of DEPTS.entries()) {
      for (const part of ["HB", "DV"]) {
        const c = n++;
        const full = c % 3 > 0;
        const card = `${id}-${dept}-${part}`;
        w.insert(`job_cards${archived ? "_archive" : ""}`, {
          id: card, orgId: org, productionOrderId: id, departmentId: full ? `d${s}` : null, departmentCode: dept, departmentName: full ? `Dept ${s}` : null, sequence: s,
          status: c % 2 ? "COMPLETED" : "WAITING", dueDate: full ? "2026-12-20" : null, wipKey: dept === "PACKING" ? "FG" : full ? part : null, wipCode: full ? `W${c}` : null,
          wipType: full ? "HEADBOARD" : null, wipLabel: full ? `Label ${c}` : null, wipQty: full ? 1 + (c % 3) : null, prerequisiteMet: c % 2,
          pic1Id: PEOPLE[c % 6], pic1Name: PEOPLE[c % 6], pic2Id: PEOPLE[(c + 2) % 5], pic2Name: PEOPLE[(c + 2) % 5], completedDate: c % 2 ? `2026-12-1${c % 9}` : null,
          estMinutes: 10 + c, actualMinutes: full ? 20 + c : null, category: full ? "BED" : null, productionTimeMinutes: 30 + c, overdue: full ? "2 days" : null,
          rackingNumber: full ? `R${c}` : null, branchKey: full ? "B" : null, distributedAt: full ? "2026-12-15T01:00:00Z" : null,
          ...(late === "" ? {} : { distributed_by: full ? "Office" : null }), ...kept,
        });
        for (let p = 1; p <= c % 4; p++) w.insert("piece_pics", { id: ++piece, orgId: org, jobCardId: card, pieceNo: p, pic1Id: PEOPLE[(c + p) % 6] || null, pic1Name: "N", pic2Id: PEOPLE[(c + p + 1) % 6], pic2Name: "M" });
      }
    }
  };
  order("bed", { salesOrderId: "so1", companySOId: "SO-1" });
  for (const [i, id] of ["sofaA", "sofaB"].entries()) order(id, { itemCategory: "SOFA", productCode: `SOFA-${i + 1}`, salesOrderId: "so2", companySOId: "SO-2" });
  order("sofaCo", { itemCategory: "SOFA", productCode: "SOFA-1", consignmentOrderId: "co1", companyCOId: "CO-1" });
  order("sofaNoFabric", { itemCategory: "SOFA", productCode: "SOFA-2", fabricCode: null, companySOId: "SO-2" });
  order("otherSofa", { itemCategory: "SOFA", productCode: "SOFA-2", companySOId: "SO-9" });
  order("done", { status: "COMPLETED", completedDate: "2026-06-01" });
  order("elsewhere", { orgId: "other", itemCategory: "SOFA", productCode: "SOFA-2", companySOId: "SO-2" });
  order("archivedBed", { status: "COMPLETED", completedDate: "2026-01-01" }, true);
  order("archivedSofa", { itemCategory: "SOFA", productCode: "SOFA-1", companySOId: "SO-0", status: "COMPLETED", completedDate: "2026-01-02" }, true);

  const log = [];
  /** `old` puts `SELECT *` back where the columns are named. */
  const handle = (old) => ({
    ...w.DB,
    prepare(sql) {
      // Lead times, sales orders and dead stock play no part here.
      if (/DISTINCT ON|spare_wip|dead_stock/.test(sql) || !/\b(production_orders|job_cards|piece_pics|bom_templates|information_schema)(_archive)?\b/.test(sql)) { const none = { bind: () => none, all: async () => ({ results: [] }), first: async () => null }; return none; }
      const list = /^SELECT (id, productionOrderId, departmentCode, sequence, [\s\S]*?) FROM /.exec(sql)?.[1];
      const skip = old && list ? (list.match(/\?/g) ?? []).length : 0;
      const s = w.DB.prepare(old && list ? sql.replace(list, "*") : sql);
      const ask = (bound) => ({ bind: (...a) => ask(bound.bind(...a.slice(skip))), first: () => bound.first(), run: () => bound.run(),
        all: async () => { const r = await bound.all(); log.push({ sql, rows: r.results }); return r; } });
      return ask(s);
    },
  });
  return { ...w, log, now: handle(false), old: handle(true) };
}

const gather = async (batches) => { const out = []; for await (const b of batches) out.push(...b); return out; };
const args = (db, dept, { archive = false, minimal = true, open = false } = {}) => [db, "hookka", null, true, archive, minimal, dept, null, null, null, open];
const LISTS = {
  "the open sheet": (db, dept) => fetchFilteredPOs(...args(db, dept, { open: true })),
  "every order": (db, dept) => gather(fetchMinimalPOBatches(...args(db, dept))),
  "every order and the archive": (db, dept) => fetchFilteredPOs(...args(db, dept, { archive: true })),
  "the full shape": (db, dept) => fetchFilteredPOs(...args(db, dept, { minimal: false })),
  "the full shape and the archive": (db, dept) => gather(fetchPOBatches(...args(db, dept, { minimal: false, archive: true }))),
  "one page": async (db, dept) => (await fetchPaginatedPOs(db, "hookka", null, true, 1, 50, false, true, dept)).data,
  "one full page and the archive": async (db, dept) => (await fetchPaginatedPOs(db, "hookka", null, true, 1, 50, true, false, dept)).data,
};

test("every list says what it said from whole rows", needsSqlite, async () => {
  const w = world();
  for (const [name, list] of Object.entries(LISTS)) {
    for (const dept of [null, ...DEPTS]) {
      w.log.length = 0;
      const got = await list(w.now, dept);
      assert.ok(w.log.some((q) => q.rows.length > 0 && /^SELECT id, productionOrderId/.test(q.sql)), `${name}, ${dept}: the cards are read by column`);
      assert.ok(got.some((o) => o.jobCards.length > 0), `${name}, ${dept}`);
      if (/archive/.test(name)) assert.ok(got.some((o) => o.id.startsWith("archived")), `${name}, ${dept}: archived orders are in`);
      assert.deepEqual(got, await list(w.old, dept), `${name}, ${dept}`);
    }
  }
});

test("a database without the newest column answers as the whole row does", needsSqlite, async () => {
  const w = world("");
  const got = await LISTS["the open sheet"](w.now, "FAB_SEW");
  assert.deepEqual(got, await LISTS["the open sheet"](w.old, "FAB_SEW"));
  assert.ok(got.flatMap((o) => o.jobCards).some((c) => c.wipLabel));
});

test("an order read back after a save equals its row in the list, and reads only its own", needsSqlite, async () => {
  const w = world();
  for (const dept of [null, ...DEPTS]) {
    const list = await LISTS["every order"](w.now, dept);
    for (const shown of list) {
      w.log.length = 0;
      const fresh = await fetchFreshMinimalPO(w.now, "hookka", shown.id, dept);
      // It has every card of the order; a sheet's list leaves out parts its department has none of.
      const inList = new Set(shown.jobCards.map((c) => c.id));
      assert.deepEqual(fresh.jobCards.filter((c) => inList.has(c.id)), shown.jobCards, `${shown.id}, ${dept}`);
      const foreign = w.log.filter((q) => /piecesDone/.test(q.sql)).flatMap((q) => q.rows).filter((r) => !r.jobCardId.startsWith(`${shown.id}-`));
      assert.deepEqual(foreign, [], "pieces of other orders");
      const boms = w.log.filter((q) => /FROM bom_templates/.test(q.sql)).flatMap((q) => q.rows.map((r) => r.productCode));
      assert.equal(boms.includes("UNUSED"), false);
      if (dept && dept !== "FAB_CUT") assert.deepEqual(boms, [], dept);
    }
    if (!dept) assert.ok(list.some((o) => o.jobCards.some((c) => c.fabricUsageMeters > 0)) && list.some((o) => o.jobCards.some((c) => c.piecesDone > 1)));
  }
});

// --- the mappers read no field that is not asked for -------------------------
const camel = (s) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
const names = (sql) => new Set(sql.replace(/CASE WHEN departmentCode = \? THEN \w+ END AS /g, "").split(", ").flatMap((c) => [c, camel(c)]));
const always = (sql) => names(sql.split(", ").filter((c) => !c.startsWith("CASE")).join(", "));

test("no mapper reads a card field that its list does not ask for", () => {
  const order = { id: "po", itemCategory: "BEDFRAME", targetEndDate: "2026-12-30", productCode: "BED-1", quantity: 1 };
  const spied = (card) => {
    const read = new Set();
    return { read, card: new Proxy(card, { get: (t, k) => (typeof k === "string" && read.add(k), t[k]) }) };
  };
  const check = (run, asked, what, departmentCode) => {
    const { read, card } = spied({ id: "c", productionOrderId: "po", departmentCode });
    run(card);
    assert.ok(read.size >= 9, what);
    assert.deepEqual([...read].filter((f) => !asked.has(f) && f !== "distributedBy"), [], what);
    if (read.has("distributedBy")) assert.ok(asked.has("distributed_by"), what);
  };
  const minimal = (dept) => (card) => rowToMinimalPO(order, [card], undefined, null, null, null, null, dept);
  for (const own of DEPTS) check(minimal(null), names(cardColumns(true, null).sql), `overview, ${own}`, own);
  for (const own of DEPTS) check(minimal(own), names(cardColumns(true, own).sql), `${own}'s own card`, own);
  // wipQty is looked at before the short card is returned, and is not on it.
  for (const other of ["FOAM", null]) check(minimal("PACKING"), always(cardColumns(true, "PACKING").sql).add("wipQty"), `another department's card (${other})`, other);
  check((card) => rowsToPOsBatch([order], [card], []), names(cardColumns(false, null).sql), "full shape", "FOAM");
  check((card) => rowToPO(order, [card], []), names(cardColumns(false, null).sql), "one full order", "FOAM");
});

// --- the worker's own cards --------------------------------------------------
/** As it was until 1 Jan 2027: two statements of whole rows. */
async function wholeOwnCards(db, me, { sql, binds }) {
  const ask = async (where) => (await db.prepare(`SELECT * FROM job_cards WHERE ${where} AND ${sql}`).bind(me, me, ...binds).all()).results;
  const slot = await ask("(pic1Id = ? OR pic2Id = ?)");
  const seen = new Set(slot.map((c) => c.id));
  return [...slot, ...(await ask("id IN (SELECT jobCardId FROM piece_pics WHERE pic1Id = ? OR pic2Id = ?)")).filter((c) => !seen.has(c.id))];
}

test("a worker's cards are the same ones, in the same order, each read once", needsSqlite, async () => {
  const w = world();
  for (const me of ["w1", "w2", "w3", "nobody"]) {
    for (const filter of [openOrFinishedOn("2026-12-13"), finishedBetween("2026-12-01", "2026-12-31"), finishedBetween("2026-12-13", "2026-12-15")]) {
      w.log.length = 0;
      const got = await loadOwnCards(w.now, me, filter);
      assert.equal(w.log.reduce((sum, q) => sum + q.rows.length, 0), got.length, "no card comes twice");
      const before = await wholeOwnCards(w.DB, me, filter);
      assert.equal(got.length > 0, me !== "nobody");
      assert.deepEqual(got.map((c) => ({ ...c })), before.map((c) => Object.fromEntries(Object.keys(got[0]).map((k) => [k, c[k]]))), me);
    }
  }
});
