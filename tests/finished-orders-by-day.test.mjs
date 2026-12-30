// BUG-2026-12-25-941: the overview asked Postgres for finished orders five times
// and for every job card two or three times. It now reads each once and derives
// the month, day and range figures here.
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";

import dashboardOverview from "../src/api/routes/dashboard-overview.ts";

const FINISHED = [
  { day: "2024-12-31", cat: "BEDFRAME", customerName: "A", units: 9, revenueSen: 900 },
  { day: "2025-01-02", cat: "BEDFRAME", customerName: "A", units: 2, revenueSen: 200 },
  { day: "2025-01-02", cat: "BEDFRAME", customerName: "B", units: 3, revenueSen: 300 },
  { day: "2025-01-02", cat: "SOFA", customerName: "A", units: 7, revenueSen: 70 },
  { day: "2025-01-02", cat: "OTHER", customerName: "A", units: 5, revenueSen: null },
  { day: "2025-01-31", cat: "BEDFRAME", customerName: "B", units: 4, revenueSen: 400 },
  { day: "2025-02-01", cat: "BEDFRAME", customerName: "A", units: 8, revenueSen: 800 },
  { day: "2025-3-5", cat: "BEDFRAME", customerName: "A", units: 1, revenueSen: 50 },
];

const card = (over) => ({ departmentCode: "UPHOLSTERY", status: "COMPLETED", estMinutes: 5400, wipQty: 1, completedDate: "2025-01-15", hasPo: true, cat: "BEDFRAME", poStatus: "COMPLETED", poBirth: "2025-01-01", ...over });

async function build(period, cards = []) {
  const statements = [];
  const db = {
    prepare(sql) {
      statements.push(sql);
      const stmt = {
        bind: () => stmt,
        all: async () => ({ results: /per_po AS \(/.test(sql) ? FINISHED : /AS "hasPo"/.test(sql) ? cards : [], success: true }),
        first: async () => null,
        run: async () => ({ success: true, meta: { changes: 0 } }),
        raw: async () => [],
      };
      return stmt;
    },
    batch: async (stmts) => stmts.map(() => ({ results: [], success: true })),
  };
  const background = [];
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("orgId", "hookka");
    c.set("DB", db);
    c.set("userRole", "SUPER_ADMIN");
    c.set("userId", "u1");
    await next();
  });
  app.route("/", dashboardOverview);
  const kv = { get: async () => null, put: async () => {}, delete: async () => {} };
  const res = await app.request(`/?period=${period}`, undefined, { SESSION_CACHE: kv }, { waitUntil: (p) => background.push(Promise.resolve(p).catch(() => {})), passThroughOnException() {} });
  assert.equal(res.status, 200, await res.clone().text());
  await Promise.all(background);
  return { statements, body: await res.json() };
}

for (const period of ["2025-01", "2025-Q1", "2025", "all"]) {
  test(`${period}: finished orders and job cards are each read once`, async () => {
    const { statements } = await build(period);
    const finished = statements.filter((s) => /per_po AS \(/.test(s));
    assert.equal(finished.length, 1);
    assert.doesNotMatch(finished[0], /unit_completed_at[^,\n]*(>=|<=|= \?)/, "no date filter: it makes Postgres pick the slow plan");
    assert.match(finished[0], /SUM\([\s\S]+ \* po\.quantity\) END AS revenue/, "revenue is price x quantity");
    const cards = statements.filter((s) => /FROM job_cards( jc)?\s/.test(s) && /WHERE (jc\.)?orgId = \?/.test(s));
    assert.equal(cards.length, 1);
    assert.match(cards[0], /jc\.completedDate >= \?/, "cards finished long ago stay in the database");
  });
}

test("a closed month's figures count only that month's days", async () => {
  const { production, monthlyRevenue } = (await build("2025-01")).body;
  assert.equal(production.completedRange.bedframeUnits, 9, "2 + 3 + 4; not sofa, other or the neighbouring days");
  assert.equal(production.completedLast7.find((d) => d.date === "2025-01-02").bedframeUnits, 5);
  assert.equal(production.completedYesterday.bedframeUnits, 4, "a past month's headline day is its last day");
  assert.equal(monthlyRevenue.find((m) => m.month === "2025-01").productionSen, 970);
});

test("a quarter's weeks start on Monday and skip days outside the quarter", async () => {
  const { weeklyRevenue } = (await build("2025-Q1")).body;
  const week = (monday) => weeklyRevenue.find((w) => w.week === monday).productionSen;
  assert.equal(week("2024-12-30"), 570, "31 Dec shares the week but not the quarter");
  assert.equal(week("2025-01-27"), 1200, "31 Jan and 1 Feb are one week");
  assert.equal(week("2025-03-03"), 50, "a date stored without leading zeros");
});

test("a card with no production order adds nothing to a department's capacity", async () => {
  const capacity = async (cards) => {
    const { production } = (await build("2025-01", cards)).body;
    return production.backlogByDept.find((d) => d.dept === "Upholstery").dailyCapMin;
  };
  const one = await capacity([card()]);
  assert.ok(one > 0);
  assert.equal(await capacity([card(), card({ hasPo: false, cat: null, poStatus: null, poBirth: null })]), one);
  assert.ok(await capacity([card(), card()]) > one, "a real second card does count");
});
