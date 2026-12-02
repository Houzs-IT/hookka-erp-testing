// ---------------------------------------------------------------------------
// piece-pics-first-scan-race.test.mjs — BUG-2026-12-02-701.
//
// Two workers scan a card that has never been scanned, at the same moment.
// Both requests see no piece_pics rows and both insert piece 1. The second
// insert broke piece_pics_jc_piece_uniq (jobCardId, pieceNo), so that worker
// got a 500 instead of co-signing as PIC2. Found on staging, 2 Dec.
//
// The stub enforces the unique index the way Postgres does: a plain INSERT
// throws, `ON CONFLICT DO NOTHING` skips the row.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Node 22.6+ strips types natively.
}

const { ensurePiecePicsForJc } = await import("../src/api/routes/production-orders/_helpers.ts");
const { claimPieceSlot } = await import("../src/api/lib/scan-piece-claim.ts");

function makeDb() {
  const state = { slots: [], nextId: 1 };
  const tick = () => new Promise((r) => setImmediate(r));
  const empty = (v) => v == null || v === "";

  function exec(sql, a) {
    const s = sql.replace(/\s+/g, " ").trim();
    const meta = (n) => ({ meta: { changes: n }, results: [] });
    if (s.startsWith("ALTER TABLE piece_pics ADD COLUMN IF NOT EXISTS")) return meta(0);
    if (s === "SELECT * FROM piece_pics WHERE jobCardId = ? ORDER BY pieceNo") {
      return {
        results: state.slots
          .filter((x) => x.jobCardId === a[0])
          .sort((x, y) => x.pieceNo - y.pieceNo)
          .map((x) => ({ ...x })),
      };
    }
    if (s.startsWith("INSERT INTO piece_pics")) {
      const dup = state.slots.some((x) => x.jobCardId === a[0] && x.pieceNo === a[1]);
      if (dup) {
        if (/ON CONFLICT DO NOTHING$/.test(s)) return meta(0);
        throw new Error('duplicate key value violates unique constraint "piece_pics_jc_piece_uniq"');
      }
      state.slots.push({ id: state.nextId++, jobCardId: a[0], pieceNo: a[1], pic1Id: null, pic2Id: null });
      return meta(1);
    }
    if (/^UPDATE piece_pics SET pic1Id = \?, pic1Name = \?, completedAt = \?, lastScanAt = \? WHERE id = \? AND \(pic1Id IS NULL OR pic1Id = ''\)$/.test(s)) {
      const row = state.slots.find((x) => x.id === a[4]);
      if (!row || !empty(row.pic1Id)) return meta(0);
      Object.assign(row, { pic1Id: a[0], pic1Name: a[1] });
      return meta(1);
    }
    if (/^UPDATE piece_pics SET pic2Id = \?, pic2Name = \?, lastScanAt = \? WHERE id = \? AND \(pic2Id IS NULL OR pic2Id = ''\) AND pic1Id IS NOT NULL AND pic1Id <> '' AND pic1Id <> \?$/.test(s)) {
      const row = state.slots.find((x) => x.id === a[3]);
      if (!row || !empty(row.pic2Id) || empty(row.pic1Id) || row.pic1Id === a[4]) return meta(0);
      Object.assign(row, { pic2Id: a[0], pic2Name: a[1] });
      return meta(1);
    }
    throw new Error(`unstubbed SQL: ${s}`);
  }

  return {
    state,
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...b) {
          args = b;
          return stmt;
        },
        async run() {
          await tick();
          return exec(sql, args);
        },
        async all() {
          await tick();
          return { results: exec(sql, args).results ?? [] };
        },
        async first() {
          await tick();
          return exec(sql, args).first ?? null;
        },
        _exec: () => exec(sql, args),
      };
      return stmt;
    },
    async batch(stmts) {
      await tick();
      return stmts.map((st) => st._exec()); // a throw fails the whole batch, as a transaction would
    },
  };
}

const JC = { id: "jc-first", wipQty: 1 };
const NOW = "2026-12-02T03:00:00.000Z";

test("two first scans of a never-scanned card: both get the slot, one PIC1 and one PIC2, no error", async () => {
  const db = makeDb();
  const scan = async (worker) => {
    const slots = await ensurePiecePicsForJc(db, JC);
    return claimPieceSlot(db, slots[0].id, worker, NOW);
  };
  const took = await Promise.all([
    scan({ id: "w-a", name: "Worker A" }),
    scan({ id: "w-b", name: "Worker B" }),
  ]);
  assert.deepEqual([...took].sort(), [1, 2]);
  assert.equal(db.state.slots.length, 1, "still one row for piece 1");
  const [slot] = db.state.slots;
  assert.notEqual(slot.pic1Id, slot.pic2Id);
  assert.ok(slot.pic1Id && slot.pic2Id);
});

test("a card with several pieces gets each piece once when two first scans race", async () => {
  const db = makeDb();
  const card = { id: "jc-three", wipQty: 3 };
  const [ra, rb] = await Promise.all([ensurePiecePicsForJc(db, card), ensurePiecePicsForJc(db, card)]);
  assert.deepEqual(ra.map((r) => r.pieceNo), [1, 2, 3]);
  assert.deepEqual(rb.map((r) => r.pieceNo), [1, 2, 3]);
  assert.equal(db.state.slots.length, 3);
});
