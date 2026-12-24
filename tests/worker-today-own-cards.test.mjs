// GET /api/worker/today reads only open cards and the cards finished today, and
// answers exactly what counting over ALL of the worker's cards gives.
// BUG-2026-12-25-947.
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { factory, makeDb, needsSqlite, TODAY, WORKERS } from "./_worker-phone-db.mjs";
import workerApp from "../src/api/routes/worker.ts";

const finished = (c) => c.status === "COMPLETED" || c.status === "TRANSFERRED";
const finishedToday = (c) => finished(c) && (c.completedDate ?? "").slice(0, 10) === TODAY;
const open = (c) => ["IN_PROGRESS", "WAITING", "PAUSED"].includes(c.status);

/** The old rule, over everything he ever touched. */
function countEverything({ job_cards, piece_pics }, me) {
  const out = { pending: 0, inProgress: 0, doneToday: 0, doneByDept: {} };
  for (const card of job_cards) {
    const inSlot = card.pic1Id === me || card.pic2Id === me;
    const pieces = piece_pics.filter((p) => p.jobCardId === card.id);
    const mine = pieces.filter((p) => p.pic1Id === me || p.pic2Id === me).length;
    if (!inSlot && !mine) continue;
    if (card.status === "IN_PROGRESS") out.inProgress++;
    if (card.status === "WAITING" || card.status === "PAUSED") out.pending++;
    const done = finishedToday(card) ? (pieces.length ? mine : 1) : 0;
    if (!done) continue;
    out.doneToday += done;
    out.doneByDept[card.departmentCode] = (out.doneByDept[card.departmentCode] ?? 0) + done;
  }
  return out;
}

async function today(rows, me) {
  const db = makeDb(rows);
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("DB", db.DB); await next(); });
  app.route("/", workerApp);
  const res = await app.request("/today", { headers: { "x-worker-token": `t-${me}` } });
  assert.equal(res.status, 200);
  return { data: (await res.json()).data, db };
}

test("the counters equal a count over all of the worker's cards", needsSqlite, async () => {
  const rows = factory();
  for (const me of WORKERS) {
    const { pending, inProgress, doneToday, doneByDept } = (await today(rows, me)).data;
    const expected = countEverything(rows, me);
    assert.ok(expected.doneToday > 5 && expected.pending > 5, "the made-up factory is busy enough");
    assert.deepEqual({ pending, inProgress, doneToday, doneByDept }, expected, me);
  }
});

test("a card finished on another day is not read, nor are its pieces", needsSqlite, async () => {
  const rows = factory();
  const byId = new Map(rows.job_cards.map((c) => [c.id, c]));
  const { db } = await today(rows, "w1");
  const cards = db.read("job_cards");
  assert.ok(cards.length > 0);
  assert.deepEqual(cards.filter((c) => !open(c) && !finishedToday(c)).map((c) => c.id), []);
  assert.deepEqual(db.read("piece_pics").filter((p) => !finishedToday(byId.get(p.jobCardId))).map((p) => p.jobCardId), []);
});
