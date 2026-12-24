// ---------------------------------------------------------------------------
// scan-pic-race.test.mjs — BUG-2026-11-30-692.
//
// Two workers scanning the last open piece in the same second. Before the fix
// each scan handler checked `!slot.pic1Id` on a stale read and then wrote the
// slot unguarded: the later write replaced the first worker's PIC, and both
// requests ran the completion cascade, so labour posted twice.
//
// Behaviour tests against an in-memory stub of the exact statements the real
// helpers issue. Each "racer" is started with the same stale read, then the
// writes interleave at their awaits (Promise.all), as two requests would.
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

const { claimPieceSlot, rollupScannedCard } = await import("../src/api/lib/scan-piece-claim.ts");
const { postJobCardLabor } = await import("../src/api/lib/po-cost-cascade.ts");

const empty = (v) => v == null || v === "";

function makeDb({ slots = [], cards = [], workers = [] } = {}) {
  const state = { slots, cards, workers, ledger: [], laborMarks: new Set() };
  const tick = () => new Promise((r) => setImmediate(r)); // let racers interleave

  function exec(sql, a) {
    const s = sql.replace(/\s+/g, " ").trim();
    const meta = (n) => ({ meta: { changes: n }, results: [] });
    if (/^CREATE TABLE IF NOT EXISTS labor_post_marks/.test(s)) return meta(0);
    if (/information_schema|pg_catalog|pg_indexes/i.test(s)) return { results: [] }; // self-apply catalog probe
    if (/^UPDATE piece_pics SET pic1Id = \?, pic1Name = \?, completedAt = \?, lastScanAt = \? WHERE id = \? AND \(pic1Id IS NULL OR pic1Id = ''\)$/.test(s)) {
      const row = state.slots.find((x) => x.id === a[4]);
      if (!row || !empty(row.pic1Id)) return meta(0);
      Object.assign(row, { pic1Id: a[0], pic1Name: a[1], completedAt: a[2], lastScanAt: a[3] });
      return meta(1);
    }
    if (/^UPDATE piece_pics SET pic2Id = \?, pic2Name = \?, lastScanAt = \? WHERE id = \? AND \(pic2Id IS NULL OR pic2Id = ''\) AND pic1Id IS NOT NULL AND pic1Id <> '' AND pic1Id <> \?$/.test(s)) {
      const row = state.slots.find((x) => x.id === a[3]);
      if (!row || !empty(row.pic2Id) || empty(row.pic1Id) || row.pic1Id === a[4]) return meta(0);
      Object.assign(row, { pic2Id: a[0], pic2Name: a[1], lastScanAt: a[2] });
      return meta(1);
    }
    if (s === "SELECT * FROM piece_pics WHERE jobCardId = ?" || s === "SELECT jobCardId, pic1Id, pic2Id FROM piece_pics WHERE jobCardId IN (?)") {
      return { results: state.slots.filter((x) => x.jobCardId === a[0]).map((x) => ({ ...x })) };
    }
    if (/^UPDATE job_cards SET status = \?.* WHERE id = \? AND status NOT IN \('COMPLETED','TRANSFERRED'\)$/.test(s)) {
      const jc = state.cards.find((x) => x.id === a[8]);
      if (!jc || ["COMPLETED", "TRANSFERRED"].includes(jc.status)) return meta(0);
      Object.assign(jc, { status: a[0], completedDate: a[1], completedAt: a[2], overdue: a[3], pic1Id: a[4], pic1Name: a[5], pic2Id: a[6], pic2Name: a[7] });
      return meta(1);
    }
    if (/^UPDATE job_cards SET pic1Id = \?, pic1Name = \?, pic2Id = \?, pic2Name = \?, updated_at = NOW\(\) WHERE id = \?$/.test(s)) {
      const jc = state.cards.find((x) => x.id === a[4]);
      if (!jc) return meta(0);
      Object.assign(jc, { pic1Id: a[0], pic1Name: a[1], pic2Id: a[2], pic2Name: a[3] });
      return meta(1);
    }
    if (/^SELECT (\*|id, productionOrderId.*) FROM job_cards WHERE id = \?$/.test(s)) {
      const jc = state.cards.find((x) => x.id === a[0]);
      return { first: jc ? { ...jc } : null };
    }
    if (/^SELECT DISTINCT refId FROM cost_ledger WHERE type = 'LABOR_POSTED'/.test(s)) {
      return { results: state.ledger.filter((r) => a.includes(r.refId)).map((r) => ({ refId: r.refId })) };
    }
    if (/^SELECT id, productionOrderId.* FROM job_cards WHERE id IN \(\?\)$/.test(s)) {
      return { results: state.cards.filter((x) => a.includes(x.id)).map((x) => ({ ...x })) };
    }
    if (s.startsWith("SELECT value FROM kv_config")) return { first: null };
    if (s.startsWith("SELECT id, basicSalarySen")) {
      return { results: state.workers.filter((w) => a.includes(w.id)) };
    }
    if (s === "INSERT INTO labor_post_marks (job_card_id, created_at) VALUES (?, ?)") {
      if (state.laborMarks.has(a[0])) {
        throw new Error('duplicate key value violates unique constraint "labor_post_marks_pkey"');
      }
      state.laborMarks.add(a[0]);
      return meta(1);
    }
    if (s.startsWith("INSERT INTO cost_ledger")) {
      // Nine values per ledger row.
      for (let i = 0; i < a.length; i += 9) {
        state.ledger.push({ refId: a[i + 6], totalCostSen: a[i + 5], workerId: a[i + 8] ?? null });
      }
      return meta(a.length / 9);
    }
    throw new Error(`unstubbed SQL: ${s}`);
  }

  const db = {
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
    // One transaction: a throwing statement rolls back the ledger rows and
    // marks the earlier statements of the same batch wrote.
    async batch(stmts) {
      await tick();
      const ledgerLen = state.ledger.length;
      const marks = new Set(state.laborMarks);
      try {
        return stmts.map((st) => st._exec());
      } catch (err) {
        state.ledger.length = ledgerLen;
        state.laborMarks = marks;
        throw err;
      }
    },
  };
  return db;
}

const A = { id: "w-a", name: "Worker A" };
const B = { id: "w-b", name: "Worker B" };
const C = { id: "w-c", name: "Worker C" };
const NOW = "2026-11-30T03:00:00.000Z";

test("two workers claim the same open piece at once: one is PIC1, the other PIC2, nobody is overwritten", async () => {
  const db = makeDb({ slots: [{ id: "s1", jobCardId: "jc1", pieceNo: 1, pic1Id: null, pic2Id: null }] });
  const [ta, tb] = await Promise.all([
    claimPieceSlot(db, "s1", A, NOW),
    claimPieceSlot(db, "s1", B, NOW),
  ]);
  assert.deepEqual([ta, tb].sort(), [1, 2]);
  const row = db.state.slots[0];
  assert.notEqual(row.pic1Id, row.pic2Id);
  assert.deepEqual([row.pic1Id, row.pic2Id].sort(), ["w-a", "w-b"]);
});

test("a full piece takes no one else, and a worker never co-signs their own piece", async () => {
  const db = makeDb({ slots: [{ id: "s1", jobCardId: "jc1", pieceNo: 1, pic1Id: "w-a", pic1Name: "Worker A", pic2Id: null }] });
  assert.equal(await claimPieceSlot(db, "s1", A, NOW), 0); // already PIC1
  assert.equal(await claimPieceSlot(db, "s1", B, NOW), 2);
  assert.equal(await claimPieceSlot(db, "s1", C, NOW), 0); // both places taken
  assert.equal(db.state.slots[0].pic1Id, "w-a");
  assert.equal(db.state.slots[0].pic2Id, "w-b");
});

test("two racing rollups of the same card: only one runs the completion cascade, both PICs reach the card", async () => {
  const card = { id: "jc1", status: "IN_PROGRESS", departmentCode: "UPHOLSTERY" };
  const db = makeDb({
    cards: [card],
    slots: [{ id: "s1", jobCardId: "jc1", pieceNo: 1, pic1Id: "w-a", pic1Name: "Worker A", pic2Id: "w-b", pic2Name: "Worker B" }],
  });
  const stale = { ...card }; // both requests read the card before either wrote it
  const opts = { nowIso: NOW, today: "2026-11-30", startCard: true };
  const [ra, rb] = await Promise.all([
    rollupScannedCard(db, stale, opts),
    rollupScannedCard(db, { ...stale }, opts),
  ]);
  assert.equal([ra.jcJustCompleted, rb.jcJustCompleted].filter(Boolean).length, 1);
  assert.equal(db.state.cards[0].status, "COMPLETED");
  assert.equal(db.state.cards[0].pic1Id, "w-a");
  assert.equal(db.state.cards[0].pic2Id, "w-b");
  // The loser reports the card as it really is, not its stale in-memory copy.
  const loser = ra.jcJustCompleted ? rb : ra;
  assert.equal(loser.mergedJc.status, "COMPLETED");
});

test("postJobCardLabor called twice at once posts labour once", async () => {
  const db = makeDb({
    cards: [{ id: "jc1", productionOrderId: "po1", departmentCode: "UPHOLSTERY", status: "COMPLETED", completedDate: "2026-11-30", estMinutes: 60, actualMinutes: null, productionTimeMinutes: 60 }],
    slots: [{ id: "s1", jobCardId: "jc1", pic1Id: "w-a", pic2Id: "w-b" }],
    workers: [
      { id: "w-a", basicSalarySen: 205000, workingHoursPerDay: 9, workingDaysPerMonth: 26 },
      { id: "w-b", basicSalarySen: 205000, workingHoursPerDay: 9, workingDaysPerMonth: 26 },
    ],
  });
  const [r1, r2] = await Promise.all([
    postJobCardLabor(db, "jc1", "po1"),
    postJobCardLabor(db, "jc1", "po1"),
  ]);
  assert.equal([r1.skipped, r2.skipped].filter(Boolean).length, 1);
  assert.equal(db.state.ledger.length, 2); // one row per PIC, once
  assert.deepEqual(db.state.ledger.map((r) => r.workerId).sort(), ["w-a", "w-b"]);
});

test("a loser whose slot read predates a co-signer's claim does not drop that PIC from the card", async () => {
  // A took PIC1 and read the slots (only A). B then co-signed as PIC2 and
  // completed the card first. A's guarded write loses; its PIC-only refresh
  // must not write its stale view (pic2 = null) over the winner's.
  const card = { id: "jc1", status: "IN_PROGRESS" };
  const slot = { id: "s1", jobCardId: "jc1", pieceNo: 1, pic1Id: "w-a", pic1Name: "Worker A", pic2Id: null };
  const db = makeDb({ cards: [card], slots: [slot] });
  const realPrepare = db.prepare;
  let firstSlotRead = true;
  db.prepare = (sql) => {
    const st = realPrepare(sql);
    if (sql === "SELECT * FROM piece_pics WHERE jobCardId = ?" && firstSlotRead) {
      firstSlotRead = false;
      const all = st.all;
      st.all = async () => {
        const out = await all(); // A's view: no PIC2 yet
        Object.assign(slot, { pic2Id: "w-b", pic2Name: "Worker B" });
        Object.assign(card, { status: "COMPLETED", pic1Id: "w-a", pic1Name: "Worker A", pic2Id: "w-b", pic2Name: "Worker B" });
        return out;
      };
    }
    return st;
  };
  const r = await rollupScannedCard(db, { id: "jc1", status: "IN_PROGRESS" }, { nowIso: NOW, today: "2026-11-30", startCard: true });
  assert.equal(r.jcJustCompleted, false);
  assert.equal(card.pic2Id, "w-b", "the co-signer stays on the card the payslip reads");
  assert.equal(r.eventsBefore.status, "COMPLETED", "the loser's events diff against the winner's row, not a second completion");
});

test("write: false (a scan that took no place) leaves an unfinished card untouched", async () => {
  const card = { id: "jc1", status: "IN_PROGRESS", pic1Id: "w-legacy", pic1Name: "Legacy PIC" };
  const db = makeDb({ cards: [card], slots: [{ id: "s1", jobCardId: "jc1", pieceNo: 1, pic1Id: null, pic2Id: null }] });
  const r = await rollupScannedCard(db, { ...card }, { nowIso: NOW, today: "2026-11-30", startCard: false, write: false });
  assert.equal(r.jcJustCompleted, false);
  assert.equal(card.pic1Id, "w-legacy", "no-op scan must not rewrite the card's PIC from empty slots");
});
