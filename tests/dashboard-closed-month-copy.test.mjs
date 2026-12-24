// HK-0225: switching the dashboard back to a closed month must answer from the
// stored copy, not rebuild it. The copy used to be keyed by today's date, so the
// first view of a past month each day paid the full rebuild (7.8 s on prod,
// 2026-12-24) and a copy older than two days was pruned.
import test from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const lib = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { overviewFeedCopy, readOverviewFeed, pruneFeedSnapshots } = await lib(
  "src/api/lib/dashboard-snapshot.ts",
);

const DAY_MS = 86_400_000;
const ymdMY = (ms) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10);

// Rows live in a Map by cache_key; `sourceMax` is the newest source-table change.
function makeDb() {
  const rows = new Map();
  const db = {
    rows,
    deletes: [],
    sourceMax: "2020-01-01T00:00:00.000Z",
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
          if (sql.includes("AS t")) return { results: [{ t: db.sourceMax }] };
          return { results: [] };
        },
        async run() {
          if (sql.includes("INSERT INTO")) {
            const [, cacheKey, data, builtFrom, builtAt] = binds;
            rows.set(cacheKey, { data, builtFrom, builtAt, refreshCount: 1 });
          }
          if (sql.startsWith("DELETE")) {
            db.deletes.push(sql);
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
  return db;
}

// One request for the overview of `period`, as the route makes it.
async function request(db, period, closed, todayYmd, compute) {
  const background = [];
  const c = { env: {}, executionCtx: { waitUntil: (p) => background.push(p) } };
  const data = await readOverviewFeed(
    db,
    "org1",
    { version: "v1", period, todayYmd, closed, sourceTables: ["sales_orders"] },
    compute,
    c,
  );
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

  assert.equal(data.built, "yesterday", "answered with the stored copy");
  assert.equal(finished, false, "the answer did not wait for a rebuild");
  // Its Past 30d / Next 30d columns count from today: the copy says it is
  // stale, so the page asks again, and it is rebuilt behind.
  assert.ok(data.stale, "yesterday's copy is marked stale");
  await Promise.all(background);
  const again = await request(db, "2026-11", true, ymdMY(now), async () => ({ built: "never" }));
  assert.deepEqual(again.data, { built: "today" }, "the rebuilt copy is current: no stale mark");
});

test("the current month is never marked stale", async () => {
  const db = makeDb();
  const today = ymdMY(Date.now());
  await request(db, "2026-12", false, today, async () => ({ built: "first" }));
  db.sourceMax = new Date(Date.now() + 60_000).toISOString();
  const { data, background } = await request(db, "2026-12", false, today, async () => ({ built: "second" }));
  assert.deepEqual(data, { built: "first" });
  await Promise.all(background);
});

test("a closed copy counts as old from Malaysia midnight, not UTC midnight", () => {
  const halfPastMidnightMY = Date.parse("2026-12-23T16:30:00.000Z");
  const copy = overviewFeedCopy("v1", "2026-11", "2026-12-24", true, halfPastMidnightMY);
  assert.equal(copy.maxAgeMs, 30 * 60_000);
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
  assert.match(db.deletes[0], /cache_key NOT LIKE '%:closed'/);
  assert.deepEqual([...db.rows.keys()].sort(), ["overview:v1:2026-11:closed", "overview:v1:2026-12:2026-12-24"]);
});
