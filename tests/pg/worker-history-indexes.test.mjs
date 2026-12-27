// History lists the cards one worker finished. The indexes the app makes for it must be
// ones Postgres can use for the app's own statements: an expression index that differs
// from the query by a collation or a cast is silently never used.
import test from "node:test";
import assert from "node:assert/strict";
import { openPackDb } from "../_worker-pack-db.mjs";
import { finishedBetween, loadOwnCards } from "../../src/api/lib/worker-own-cards.ts";
import { ensureWorkerPerfIndices } from "../../src/api/lib/worker-perf.ts";

test("the piece scans and the finished day are both found by index", async () => {
  const db = openPackDb();
  await ensureWorkerPerfIndices(db);
  const asked = [];
  await loadOwnCards(
    { prepare: (sql) => ({ bind: (...binds) => ({ all: async () => (asked.push({ sql, binds }), { results: [] }) }) }) },
    "w1",
    finishedBetween("2026-12-01", "2026-12-31"),
  );
  const day = finishedBetween("2026-12-01", "2026-12-31");
  await db.prepare("SET enable_seqscan = off").run();
  const plan = async ({ sql, binds }) => JSON.stringify((await db.prepare(`EXPLAIN ${sql}`).bind(...binds).all()).results);
  const byPiece = await plan(asked.find((q) => q.sql.includes("piece_pics")));
  assert.match(byPiece, /idx_piece_pics_pic1/);
  assert.match(byPiece, /idx_piece_pics_pic2/);
  assert.match(await plan({ sql: `SELECT id FROM job_cards WHERE ${day.sql}`, binds: day.binds }), /idx_job_cards_completed_day/);
});
