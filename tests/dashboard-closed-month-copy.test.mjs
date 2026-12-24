// HK-0225: switching the dashboard back to a closed month must answer from the
// stored copy, not rebuild it. The copy used to be keyed by today's date, so the
// first view of a past month each day paid the full rebuild (7.8 s on prod,
// 2026-12-24) and a copy older than two days was pruned.
import test from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const lib = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { withSnapshot } = await lib("src/api/lib/snapshot.ts");
const { overviewFeedCopy, pruneFeedSnapshots, FEED_SNAPSHOT_TABLE } = await lib(
  "src/api/lib/dashboard-snapshot.ts",
);

const CONFIG = { tableName: FEED_SNAPSHOT_TABLE, sourceTables: ["sales_orders"] };
const DAY_MS = 86_400_000;
const ymdMY = (ms) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10);

// Rows live in a Map by cache_key; the source tables never change.
function makeDb() {
  const rows = new Map();
  return {
    rows,
    prepare(sql) {
      let binds = [];
      return {
        bind(...b) {
          binds = b;
          return this;
        },
        async first() {
          return sql.includes("SELECT * FROM") ? (rows.get(binds[1]) ?? null) : null;
        },
        async all() {
          if (sql.includes("information_schema")) {
            return { results: [{ tableName: "sales_orders", columnName: "updated_at" }] };
          }
          if (sql.includes("AS t")) return { results: [{ t: "2020-01-01T00:00:00.000Z" }] };
          return { results: [] };
        },
        async run() {
          if (sql.includes("INSERT INTO")) {
            const [, cacheKey, data, builtFrom, builtAt] = binds;
            rows.set(cacheKey, { data, builtFrom, builtAt, refreshCount: 1 });
          }
          if (sql.startsWith("DELETE")) {
            const keepsClosed = sql.includes(":closed");
            for (const [key, row] of rows) {
              const cutoff = keepsClosed && key.endsWith(":closed") ? binds[1] : binds[binds.length - 1];
              if (row.builtAt < cutoff) rows.delete(key);
            }
          }
          return {};
        },
      };
    },
  };
}

// One request for the overview of `period`, as the route makes it.
async function request(db, period, closed, todayYmd, compute) {
  const background = [];
  const c = { env: {}, executionCtx: { waitUntil: (p) => background.push(p) } };
  const copy = overviewFeedCopy("v1", period, todayYmd, closed);
  const data = await withSnapshot(db, CONFIG, "org1", compute, copy.cacheKey, c, {
    staleWhileRevalidate: true,
    maxAgeMs: copy.maxAgeMs,
  });
  return { data, background };
}

function aDayPasses(db) {
  for (const row of db.rows.values()) {
    row.builtAt = new Date(Date.parse(row.builtAt) - DAY_MS).toISOString();
  }
}

test("a closed month viewed yesterday is answered from its stored copy today", async () => {
  const db = makeDb();
  const now = Date.now();
  await request(db, "2026-11", true, ymdMY(now - DAY_MS), async () => ({ built: "yesterday" }));
  aDayPasses(db);

  let finished = false;
  const { data, background } = await request(db, "2026-11", true, ymdMY(now), async () => {
    await new Promise((r) => setTimeout(r, 20));
    finished = true;
    return { built: "today" };
  });

  assert.deepEqual(data, { built: "yesterday" }, "answered with the stored copy");
  assert.equal(finished, false, "the answer did not wait for a rebuild");
  // Its Past 30d / Next 30d columns count from today, so the copy is rebuilt behind.
  await Promise.all(background);
  const again = await request(db, "2026-11", true, ymdMY(now), async () => ({ built: "never" }));
  assert.deepEqual(again.data, { built: "today" });
});

test("the current month still gets a new copy each day", async () => {
  const db = makeDb();
  const now = Date.now();
  await request(db, "2026-12", false, ymdMY(now - DAY_MS), async () => ({ built: "yesterday" }));
  aDayPasses(db);
  const { data } = await request(db, "2026-12", false, ymdMY(now), async () => ({ built: "today" }));
  assert.deepEqual(data, { built: "today" });
});

test("pruning keeps a closed month's copy for 35 days, a day copy for 2", async () => {
  const db = makeDb();
  const ago = (days) => ({ data: "{}", builtFrom: "", builtAt: new Date(Date.now() - days * DAY_MS).toISOString() });
  db.rows.set("overview:v1:2026-11:closed", ago(3));
  db.rows.set("overview:v1:2026-10:closed", ago(40));
  db.rows.set("overview:v1:2026-12:2026-12-21", ago(3));
  db.rows.set("overview:v1:2026-12:2026-12-24", ago(0));
  await pruneFeedSnapshots(db, "org1");
  assert.deepEqual([...db.rows.keys()].sort(), ["overview:v1:2026-11:closed", "overview:v1:2026-12:2026-12-24"]);
});
