// GET /api/worker/history reads only the cards finished in the asked days, and
// lists what reading everything the worker ever did would list.
// BUG-2026-12-25-948.
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { daysAgo, factory, makeDb, needsSqlite, TODAY, WORKERS } from "./_worker-phone-db.mjs";
import { finishedBetween } from "../src/api/lib/worker-own-cards.ts";
import workerApp from "../src/api/routes/worker.ts";

const day = (c) => (c.completedDate ?? "").slice(0, 10);
const inRange = (c, from, to) => (c.status === "COMPLETED" || c.status === "TRANSFERRED") && day(c) >= from && day(c) <= to;
const byId = (a, b) => a.id.localeCompare(b.id);

/** The old way: all his cards ever, filtered afterwards. */
function listEverything({ job_cards, piece_pics }, me, from, to) {
  return job_cards.filter((c) => day(c) && inRange(c, from, to)).flatMap((c) => {
    const pieces = piece_pics.filter((p) => p.jobCardId === c.id);
    const mine = pieces.filter((p) => p.pic1Id === me || p.pic2Id === me).length;
    if (!mine && c.pic1Id !== me && c.pic2Id !== me) return [];
    return [{ id: c.id, piecesWorked: pieces.length ? mine : 1, totalPieces: pieces.length || c.wipQty || 1 }];
  }).sort(byId);
}

async function history(rows, me, from, to) {
  const db = makeDb(rows);
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("DB", db.DB); await next(); });
  app.route("/", workerApp);
  const res = await app.request(`/history?from=${from}&to=${to}`, { headers: { "x-worker-token": `t-${me}` } });
  assert.equal(res.status, 200);
  return { data: (await res.json()).data, db };
}

const RANGES = [[TODAY, TODAY], [daysAgo(30), TODAY], [daysAgo(9), daysAgo(1)], [daysAgo(400), daysAgo(400)]];

test("the listed cards and piece counts equal a list over everything", needsSqlite, async () => {
  const rows = factory();
  for (const me of WORKERS) {
    for (const [from, to] of RANGES) {
      const { data } = await history(rows, me, from, to);
      const got = data.completed.map((c) => ({ id: c.jobCardId, piecesWorked: c.piecesWorked, totalPieces: c.totalPieces })).sort(byId);
      const expected = listEverything(rows, me, from, to);
      assert.ok(expected.length > 0, `${me} ${from} has cards`);
      assert.deepEqual(got, expected, `${me} ${from}..${to}`);
    }
  }
});

test("no card outside the asked days is read, and every piece of a listed card is", needsSqlite, async () => {
  const rows = factory();
  const byCard = new Map(rows.job_cards.map((c) => [c.id, c]));
  const [from, to] = [daysAgo(9), daysAgo(1)];
  const { data, db } = await history(rows, "w1", from, to);
  assert.deepEqual(db.read("job_cards").filter((c) => c.id && !inRange(c, from, to)).map((c) => c.id), []);
  const pieces = db.read("piece_pics");
  assert.deepEqual(pieces.filter((p) => !inRange(byCard.get(p.jobCardId), from, to)).map((p) => p.jobCardId), []);
  for (const c of data.completed) {
    const all = rows.piece_pics.filter((p) => p.jobCardId === c.jobCardId).length;
    assert.equal(pieces.filter((p) => p.jobCardId === c.jobCardId).length, all, c.jobCardId);
  }
});

test("both ends compare the day, in plain character order", () => {
  const f = finishedBetween("2026-12-01", "2026-12-31");
  assert.equal(f.sql.split('substr(completedDate,1,10) COLLATE "C"').length - 1, 2);
  assert.deepEqual(f.binds, ["2026-12-01", "2026-12-31"]);
});

// The office: everything a helper earned over every hour he clocked. The phone took
// only the days he scanned, next to a Production Hours tile with all of them.
test("a helper's efficiency is over all his hours, as in the office", needsSqlite, async () => {
  const rows = factory();
  const [from, to] = [daysAgo(9), daysAgo(1)];
  const card = rows.job_cards[0];
  const one = { ...card, id: "helper-card", status: "COMPLETED", completedDate: daysAgo(3), pic1Id: "w3", pic2Id: null, departmentCode: "FAB_SEW", estMinutes: 120, actualMinutes: null, productionTimeMinutes: 120, wipQty: 1 };
  const hours = (date) => ({ attendanceId: null, workerId: "w3", date, hours: 5, departmentCode: "FAB_SEW", category: "SOFA" });
  const { data } = await history({ ...rows, job_cards: [one], piece_pics: [], working_hour_entries: [hours(daysAgo(3)), hours(daysAgo(4))] }, "w3", from, to);
  const t = data.totals;
  assert.equal(t.prodDeptMinutes, 600, "the day without a scan is in");
  assert.ok(t.effProductionMinutes > 0);
  assert.equal(t.efficiencyPct, Math.round((t.effProductionMinutes / t.prodDeptMinutes) * 1000) / 10, "the three figures on the screen agree");
});
