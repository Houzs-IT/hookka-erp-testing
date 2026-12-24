// HK-0225 follow-up: an overview copy is reused across days for
// the dashboard page, which re-asks when the copy is marked stale. The readers
// inside the Worker (board report, MCP summaries) read once and never re-ask,
// so they pass `dayCopy=1` and keep the day-keyed copy they had before.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Hono } from "hono";

import dashboardOverview from "../src/api/routes/dashboard-overview.ts";

const CLOSED = "2025-01";

// Every query answers no rows; the bound values and the KV keys are recorded.
// `stored` is the payload a saved feed copy holds, built yesterday.
async function read(query, stored) {
  const binds = [];
  const stateWrites = [];
  const kvKeys = [];
  const background = [];
  const db = {
    prepare(sql) {
      let bound = [];
      const stmt = {
        bind: (...a) => { bound = a; binds.push(...a); return stmt; },
        all: async () => ({ results: [], success: true }),
        first: async () =>
          stored && sql.includes("FROM dashboard_feed_snapshot")
            ? { data: JSON.stringify(stored), built_from: "", built_at: new Date(Date.now() - 86_400_000).toISOString() }
            : null,
        run: async () => {
          if (sql.includes("INTO dashboard_state_snapshots")) stateWrites.push(JSON.parse(bound[5]));
          return { success: true, meta: { changes: 0 } };
        },
        raw: async () => [],
      };
      return stmt;
    },
    batch: async (stmts) => stmts.map(() => ({ results: [], success: true })),
  };
  const kv = { get: async (k) => { kvKeys.push(k); return null; }, put: async () => {}, delete: async () => {} };
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("orgId", "hookka");
    c.set("DB", db);
    c.set("userRole", "SUPER_ADMIN");
    c.set("userId", "u1");
    await next();
  });
  app.route("/api/dashboard/overview", dashboardOverview);
  const res = await app.request(`/api/dashboard/overview?${query}`, undefined, { SESSION_CACHE: kv }, { waitUntil: (p) => background.push(Promise.resolve(p).catch(() => {})), passThroughOnException() {} });
  assert.equal(res.status, 200, await res.clone().text());
  for (let i = 0; i < background.length; i++) await background[i];
  const feedKeys = [...new Set(binds.filter((b) => typeof b === "string" && b.startsWith("overview:")))];
  const overviewKv = [...new Set(kvKeys.filter((k) => k.startsWith("dashboard:overview:")))];
  return { feedKeys, overviewKv, stateWrites, body: await res.json() };
}

test("the page reads a closed month from the cross-day copy", async () => {
  const { feedKeys, overviewKv } = await read(`period=${CLOSED}`);
  assert.equal(feedKeys.length, 1);
  assert.match(feedKeys[0], /:2025-01:closed$/);
  assert.equal(overviewKv.length, 1);
  assert.match(overviewKv[0], /:2025-01$/);
});

test("dayCopy=1 reads a closed month from today's copy, under its own KV key", async () => {
  const { feedKeys, overviewKv } = await read(`period=${CLOSED}&dayCopy=1`);
  assert.equal(feedKeys.length, 1);
  assert.match(feedKeys[0], /:2025-01:\d{4}-\d{2}-\d{2}$/);
  assert.equal(overviewKv.length, 1);
  assert.match(overviewKv[0], /:2025-01:day$/);
});

test("the current month follows the same rule", async () => {
  const thisMonth = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 7);
  const page = await read(`period=${thisMonth}`);
  const server = await read(`period=${thisMonth}&dayCopy=1`);
  assert.match(page.feedKeys[0], new RegExp(`:${thisMonth}:closed$`));
  assert.match(server.feedKeys[0], /:\d{4}-\d{2}-\d{2}$/);
  assert.notDeepEqual(server.overviewKv, page.overviewKv);
});

test("yesterday's stored copy is shown but never saved as today's backlog", async () => {
  const thisMonth = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 7);
  const { body, stateWrites } = await read(`period=${thisMonth}`, { production: { backlogMin: 777 } });
  assert.equal(body.production.backlogMin, 777, "answered with the stored copy");
  assert.ok(body.stale);
  assert.deepEqual(stateWrites.map((w) => w.backlogMin), [0], "only the rebuilt payload is saved");
});

test("the server-side readers of the overview pass dayCopy=1", () => {
  const board = readFileSync("src/api/lib/board-report-sources.ts", "utf8");
  assert.ok(board.includes("get<OverviewPayload>(overview, `/?period=${month}&dayCopy=1`)"), "board report reads the overview with dayCopy=1");
  const mcp = readFileSync("src/api/routes/mcp.ts", "utf8");
  const reads = mcp.match(/readValue\(c, token, "\/api\/dashboard\/overview", \{[^}]*\}\)/g) ?? [];
  assert.equal(reads.length, 3);
  for (const r of reads) assert.match(r, /dayCopy: 1/);
});
