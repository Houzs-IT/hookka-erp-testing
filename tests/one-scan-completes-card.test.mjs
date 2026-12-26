// ---------------------------------------------------------------------------
// one-scan-completes-card.test.mjs — owner ruling 2026-12-26 (BUG-2026-12-26,
// SO-2611-282 back-cushion pair stuck at "1/2" on Foam Cutting and Fibre).
//
// Whole-WIP rule: ONE scanned piece completes the job card, exactly as the
// Code-128 schedule barcode always has. Pieces nobody scanned keep blank
// records (no invented PICs); a later scan of their sticker still writes the
// real person; a write:false probe (the shared-QR fan-out walking every
// compartment card of a dept) must never complete a card it did not fill.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Node 22.6+ strips types natively.
}

const { claimPieceSlot, rollupScannedCard } = await import("../src/api/lib/scan-piece-claim.ts");

const empty = (v) => v == null || v === "";

function makeDb({ slots = [], cards = [] } = {}) {
  const state = { slots, cards };
  function exec(sql, a) {
    const s = sql.replace(/\s+/g, " ").trim();
    const meta = (n) => ({ meta: { changes: n }, results: [] });
    if (/^(CREATE|ALTER) TABLE/i.test(s)) return meta(0);
    if (/information_schema|pg_catalog|pg_indexes/i.test(s)) return { results: [] };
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
    if (/FROM piece_pics WHERE jobCardId/.test(s)) {
      return { results: state.slots.filter((x) => x.jobCardId === a[0]).map((x) => ({ ...x })) };
    }
    if (/^UPDATE job_cards SET status = \?/.test(s) && /status NOT IN \('COMPLETED','TRANSFERRED'\)$/.test(s)) {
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
    if (/^SELECT \* FROM job_cards WHERE id = \?$/.test(s)) {
      const jc = state.cards.find((x) => x.id === a[0]);
      return { results: jc ? [{ ...jc }] : [], first: jc ? { ...jc } : null };
    }
    throw new Error(`unstubbed SQL: ${s}`);
  }
  const db = {
    prepare(sql) {
      return {
        bind(...a) {
          return {
            run: async () => exec(sql, a),
            all: async () => exec(sql, a),
            first: async () => {
              const r = exec(sql, a);
              return r.first ?? (r.results ?? [])[0] ?? null;
            },
          };
        },
        run: async () => exec(sql, []),
        all: async () => exec(sql, []),
        first: async () => (exec(sql, []).results ?? [])[0] ?? null,
      };
    },
  };
  return { db, state };
}

const nowIso = "2026-12-26T02:30:00.000Z";
const today = "2026-12-26";
const workerA = { id: "w-a", name: "AUNG" };
const workerB = { id: "w-b", name: "BO" };

const slot = (id, jc, pieceNo, extra = {}) => ({
  id, jobCardId: jc, pieceNo,
  pic1Id: null, pic1Name: "", pic2Id: null, pic2Name: "",
  completedAt: null, lastScanAt: null, boundStickerKey: null, ...extra,
});
const card = (id, status) => ({
  id, status, completedDate: null, completedAt: null, overdue: "PENDING",
  pic1Id: null, pic1Name: "", pic2Id: null, pic2Name: "",
});

test("one scanned piece completes a 2-piece card; the other piece stays blank", async () => {
  const { db, state } = makeDb({
    slots: [slot("s1", "jc1", 1), slot("s2", "jc1", 2)],
    cards: [card("jc1", "WAITING")],
  });
  assert.equal(await claimPieceSlot(db, "s1", workerA, nowIso), 1);
  const r = await rollupScannedCard(db, state.cards[0], { nowIso, today, startCard: true });
  assert.equal(r.jcJustCompleted, true);
  assert.equal(state.cards[0].status, "COMPLETED");
  assert.equal(state.cards[0].completedDate, today);
  // The unscanned piece keeps a blank record — nobody is invented onto it.
  assert.equal(state.slots[1].pic1Id, null);
  assert.equal(state.slots[1].completedAt, null);
});

test("a write:false probe never completes a card it did not fill", async () => {
  const { db, state } = makeDb({
    slots: [slot("s1", "jc1", 1, { pic1Id: "w-a", pic1Name: "AUNG" }), slot("s2", "jc1", 2)],
    cards: [card("jc1", "IN_PROGRESS")],
  });
  const r = await rollupScannedCard(db, state.cards[0], { nowIso, today, startCard: false, write: false });
  assert.equal(r.jcJustCompleted, false);
  assert.equal(state.cards[0].status, "IN_PROGRESS");
});

test("a later scan of the blank piece records the real person without a second completion", async () => {
  const done = card("jc1", "COMPLETED");
  done.completedDate = "2026-12-24";
  const { db, state } = makeDb({
    slots: [slot("s1", "jc1", 1, { pic1Id: "w-a", pic1Name: "AUNG" }), slot("s2", "jc1", 2)],
    cards: [done],
  });
  assert.equal(await claimPieceSlot(db, "s2", workerB, nowIso), 1);
  const r = await rollupScannedCard(db, state.cards[0], { nowIso, today, startCard: false });
  assert.equal(r.jcJustCompleted, false);
  assert.equal(state.cards[0].status, "COMPLETED");
  assert.equal(state.cards[0].completedDate, "2026-12-24");
  assert.equal(state.slots[1].pic1Id, "w-b");
});

test("a card with no piece rows is never completed by the rollup", async () => {
  const { db, state } = makeDb({ slots: [], cards: [card("jc1", "WAITING")] });
  const r = await rollupScannedCard(db, state.cards[0], { nowIso, today, startCard: true });
  assert.equal(r.jcJustCompleted, false);
  assert.notEqual(state.cards[0].status, "COMPLETED");
});

test("structural pin: the criterion is some(), not every()", () => {
  const src = readFileSync(new URL("../src/api/lib/scan-piece-claim.ts", import.meta.url), "utf8");
  assert.match(src, /anyPieceDone = slotList\.some\(\(s\) => !!s\.pic1Id\)/);
  assert.doesNotMatch(src, /slotList\.length > 0 && slotList\.every\(\(s\) => !!s\.pic1Id\)/);
  assert.match(src, /anyPieceDone && !wasDone && opts\.write !== false/);
});
