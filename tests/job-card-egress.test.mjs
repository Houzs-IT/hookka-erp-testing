// BUG-2026-11-30-617: production list reads pulled far more job cards than they returned.
//  1. Dept sheets ignored the PO list's own filters when loading job cards, then
//     threw the extra cards away. Runs the real fetchFilteredPOs on SQLite.
//  2. warm-lists rebuilt PO-list copies under cache keys no page reads.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const { fetchFilteredPOs } = await import("../src/api/routes/production-orders.ts");

const ORG = "hookka";
const TODAY = "2026-11-30";

function makeDb() {
  const sql = new DatabaseSync(":memory:");
  sql.exec(`
    CREATE TABLE production_orders (
      id TEXT, orgId TEXT, poNo TEXT, companySOId TEXT, companyCOId TEXT, salesOrderId TEXT,
      itemCategory TEXT, status TEXT, completedDate TEXT, quantity INTEGER, created_at TEXT);
    CREATE TABLE job_cards (
      id TEXT, orgId TEXT, productionOrderId TEXT, departmentCode TEXT, sequence INTEGER,
      status TEXT, dueDate TEXT, wipKey TEXT, wipQty INTEGER, estMinutes INTEGER);
    CREATE TABLE piece_pics (id TEXT, orgId TEXT, jobCardId TEXT, pieceNo INTEGER, pic1Id TEXT);
  `);
  const po = sql.prepare("INSERT INTO production_orders VALUES (?,?,?,?,?,?,?,?,?,?,?)");
  const addPo = (id, so, cat, status, done, org = ORG) =>
    po.run(id, org, id, so, null, null, cat, status, done, 1, "2026-01-01");
  addPo("open", "SO-1", "SOFA", "PENDING", null);
  addPo("old-done", "SO-1", "SOFA", "COMPLETED", "2020-01-01");
  addPo("later", "SO-2", "SOFA", "PENDING", null);
  addPo("bed", "SO-3", "BEDFRAME", "PENDING", null);
  addPo("other-org", "SO-1", "SOFA", "PENDING", null, "other");

  const jc = sql.prepare("INSERT INTO job_cards VALUES (?,?,?,?,?,?,?,?,?,?)");
  for (const [poId, due, org] of [
    ["open", TODAY, ORG],
    ["old-done", TODAY, ORG],
    ["later", "2027-01-15", ORG],
    ["bed", TODAY, ORG],
    ["other-org", TODAY, "other"],
  ]) {
    ["FAB_CUT", "FAB_SEW", "UPHOLSTERY"].forEach((dept, i) =>
      jc.run(`${poId}-${dept}`, org, poId, dept, i + 1, "PENDING", due, "piece-1", 1, 10));
  }

  const loaded = [];
  const db = {
    prepare(text) {
      let binds = [];
      const run = () => {
        // Lead times, BOMs and sofa siblings are not under test.
        if (!/^\s*SELECT (\* FROM (production_orders|job_cards|piece_pics)\b|jobCardId, COUNT)/.test(text) || /productCode IS NOT NULL/.test(text)) return [];
        const rows = sql.prepare(text).all(...binds);
        if (/^\s*SELECT \* FROM job_cards\b/.test(text)) loaded.push(...rows.map((r) => r.id));
        return rows;
      };
      const stmt = {
        bind: (...b) => ((binds = b), stmt),
        all: async () => ({ results: run() }),
        first: async () => run()[0] ?? null,
        run: async () => ({ success: true }),
      };
      return stmt;
    },
  };
  return { db, loaded };
}

const cardsOf = (pos) => pos.flatMap((p) => p.jobCards.map((j) => j.id)).sort();
const cards = (...poIds) =>
  poIds.flatMap((id) => ["FAB_CUT", "FAB_SEW", "UPHOLSTERY"].map((d) => `${id}-${d}`)).sort();

for (const minimal of [true, false]) {
  for (const dept of ["FAB_CUT", "FAB_SEW"]) {
    const fetchDept = (db, { statuses = null, from = null, to = null, cat = null, exclude = false, scope = null } = {}) =>
      fetchFilteredPOs(db, ORG, statuses, true, false, minimal, dept, from, to, cat, exclude, null, scope);
    const label = `${dept} ${minimal ? "minimal" : "full"}`;

    test(`${label}: loads only listed orders' cards, for every department`, async () => {
      const { db, loaded } = makeDb();
      const pos = await fetchDept(db, { from: TODAY, to: TODAY, cat: "SOFA", exclude: true });
      assert.deepEqual(pos.map((p) => p.id), ["open"]);
      assert.deepEqual(cardsOf(pos), cards("open"), "cards from other departments must stay");
      assert.deepEqual(loaded.sort(), cards("open"));
    });

    test(`${label}: status and customer filters keep their values in order`, async () => {
      const { db, loaded } = makeDb();
      const pos = await fetchDept(db, {
        statuses: ["PENDING"], from: TODAY, to: TODAY, cat: "SOFA",
        scope: { clause: "companySOId = ?", binds: ["SO-1"] },
      });
      assert.deepEqual(pos.map((p) => p.id), ["open"]);
      assert.deepEqual(cardsOf(pos), cards("open"));
      assert.deepEqual(loaded.sort(), cards("open"));
    });

    test(`${label}: with no filters, every order keeps all its cards`, async () => {
      const { db, loaded } = makeDb();
      const pos = await fetchDept(db);
      const all = cards("open", "old-done", "later", "bed");
      assert.deepEqual(cardsOf(pos), all);
      assert.deepEqual(loaded.sort(), all);
    });
  }
}

test("warm-lists does not rebuild production order lists, but keeps its other steps", () => {
  const worker = readFileSync(resolve(process.cwd(), "src/api/worker.ts"), "utf8");
  const start = worker.indexOf('app.post("/api/internal/warm-lists"');
  assert.ok(start > 0);
  const handler = worker.slice(start, worker.indexOf("\n});", start));
  assert.doesNotMatch(handler, /warmPoList/);
  for (const kept of ["warmOverdueCounts", "loadDoValueMapCached", "warmComplianceReport"]) {
    assert.ok(handler.includes(kept), `${kept} must stay`);
  }
});
