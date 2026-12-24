// HK-0225: opening the dashboard on any month must answer from the stored copy,
// not rebuild it. The copy used to be keyed by today's date, so the first view
// each day paid the full rebuild (7.8 s on prod, 2026-12-24) and a copy older
// than two days was pruned.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const lib = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { overviewFeedCopy, readOverviewFeed, pruneFeedSnapshots } = await lib(
  "src/api/lib/dashboard-snapshot.ts",
);

const { planStaleRetry, NO_STALE_RUN } = await lib("src/lib/stale-refresh.ts");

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
            // The one LIKE in the statement, read as SQL does: % any run, _ one character.
            const like = /cache_key (NOT )?LIKE '([^']+)'/.exec(sql);
            const re = new RegExp(`^${like[2].replace(/%/g, ".*").replace(/_/g, ".")}$`);
            for (const [key, row] of rows) {
              const shortLived = re.test(key) !== !!like[1];
              if (row.builtAt < (shortLived ? binds[2] : binds[1])) rows.delete(key);
            }
          }
          return {};
        },
      };
    },
  };
  return db;
}

// One request for the overview of `period`, as the route makes it. `crossDay` is
// false for a reader that sends dayCopy=1.
async function request(db, period, crossDay, todayYmd, compute) {
  const background = [];
  const c = { env: {}, executionCtx: { waitUntil: (p) => background.push(p) } };
  const data = await readOverviewFeed(
    db,
    "org1",
    { version: "v1", period, todayYmd, crossDay, sourceTables: ["sales_orders"] },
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

test("the current month answers with the copy it has and says it is being rebuilt", async () => {
  const db = makeDb();
  const today = ymdMY(Date.now());
  await request(db, "2026-12", true, today, async () => ({ built: "first" }));
  db.sourceMax = new Date(Date.now() + 60_000).toISOString();
  const { data, background } = await request(db, "2026-12", true, today, async () => ({ built: "second" }));
  assert.equal(data.built, "first");
  assert.equal(data.stale?.sourceMax, db.sourceMax);
  await Promise.all(background);
});

test("a copy from before today keeps the page asking until the rebuild lands", async () => {
  const db = makeDb();
  const now = Date.now();
  await request(db, "2026-12", true, ymdMY(now - DAY_MS), async () => ({ built: "yesterday" }));
  aDayPasses(db);
  // No order changed overnight: the copy is only old. Two answers 10 s apart,
  // the rebuild still running at the second.
  let finish;
  const slow = () => new Promise((r) => { finish = () => r({ built: "today" }); });
  const first = await request(db, "2026-12", true, ymdMY(now), slow);
  const one = planStaleRetry(NO_STALE_RUN, first.data);
  assert.ok(one.retryInMs, "asks again after the first answer");
  const second = await request(db, "2026-12", true, ymdMY(now), slow);
  assert.ok(planStaleRetry(one.run, second.data).retryInMs, "and again while the rebuild is still running");
  finish();
  await Promise.all([...first.background, ...second.background]);
  const third = await request(db, "2026-12", true, ymdMY(now), slow);
  assert.deepEqual(third.data, { built: "today" });
});

test("a closed copy counts as old from Malaysia midnight, not UTC midnight", () => {
  const halfPastMidnightMY = Date.parse("2026-12-23T16:30:00.000Z");
  const copy = overviewFeedCopy("v1", "2026-11", "2026-12-24", true, halfPastMidnightMY);
  assert.equal(copy.maxAgeMs, 30 * 60_000);
});

test("the first view of the current month each day does not wait for a build", async () => {
  const db = makeDb();
  const now = Date.now();
  await request(db, "2026-12", true, ymdMY(now - DAY_MS), async () => ({ built: "yesterday" }));
  aDayPasses(db);
  const { data, background } = await request(db, "2026-12", true, ymdMY(now), async () => ({ built: "today" }));
  assert.equal(data.built, "yesterday", "answered with the stored copy");
  assert.ok(data.stale, "marked, so the page asks again");
  await Promise.all(background);
});

test("a reader that cannot ask again gets a copy built today", async () => {
  const db = makeDb();
  const now = Date.now();
  await request(db, "2026-12", false, ymdMY(now - DAY_MS), async () => ({ built: "yesterday" }));
  aDayPasses(db);
  const { data } = await request(db, "2026-12", false, ymdMY(now), async () => ({ built: "today" }));
  assert.deepEqual(data, { built: "today" });
});

test("pruning keeps a cross-day copy for 35 days, a day copy for 2", async () => {
  const db = makeDb();
  const ago = (days) => ({ data: "{}", builtFrom: "", builtAt: new Date(Date.now() - days * DAY_MS).toISOString() });
  db.rows.set("overview:v1:2026-11:closed", ago(3));
  db.rows.set("overview:v1:2026-10:closed", ago(40));
  db.rows.set("prototype:v17", ago(3));
  db.rows.set("overview:v1:2026-12:2026-12-21", ago(3));
  db.rows.set("overview:v1:2026-12:2026-12-24", ago(0));
  await pruneFeedSnapshots(db, "org1");
  assert.deepEqual([...db.rows.keys()].sort(), ["overview:v1:2026-11:closed", "overview:v1:2026-12:2026-12-24", "prototype:v17"]);
});

test("a phone that opens on yesterday's copy ends up showing today's", async () => {
  const db = makeDb();
  const now = Date.now();
  await request(db, "2026-12", true, ymdMY(now - DAY_MS), async () => ({ built: "yesterday" }));
  aDayPasses(db);

  // The loop useCachedJson runs with retryStale: show the answer, then ask again
  // for as long as planStaleRetry says to.
  const shown = [];
  let run = NO_STALE_RUN;
  let retryInMs = 0;
  while (retryInMs !== null) {
    const { data, background } = await request(db, "2026-12", true, ymdMY(now), async () => ({ built: "today" }));
    shown.push(data.built);
    ({ run, retryInMs } = planStaleRetry(run, data));
    await Promise.all(background);
  }
  assert.deepEqual(shown, ["yesterday", "today"]);
});

// Without retryStale a page keeps the first answer, which can be yesterday's.
test("every page that reads the overview or the shared feed asks again while the copy is stale", () => {
  const FEED = /FEED_URL|["'`]\/api\/dashboard\/(prototype["'`]|overview\?)/;
  const callsIn = (src) => {
    const calls = [];
    for (const m of src.matchAll(/useCachedJson(<|\()/g)) {
      const open = src.indexOf("(", m.index);
      let depth = 0;
      let end = open;
      do {
        if (src[end] === "(") depth++;
        else if (src[end] === ")") depth--;
        end++;
      } while (depth > 0 && end < src.length);
      calls.push(src.slice(open, end));
    }
    return calls;
  };
  const readers = { phone: 0, desktop: 0 };
  const missing = [];
  for (const rel of readdirSync("src/pages", { recursive: true })) {
    if (!/\.tsx?$/.test(rel)) continue;
    for (const call of callsIn(readFileSync(resolve("src/pages", rel), "utf8"))) {
      if (!FEED.test(call)) continue;
      readers[/^m[\\/]/.test(rel) ? "phone" : "desktop"]++;
      if (!/retryStale: true/.test(call)) missing.push(`${rel}: ${call.slice(0, 90)}`);
    }
  }
  assert.ok(readers.phone >= 10 && readers.desktop >= 9, `found ${JSON.stringify(readers)}`);
  assert.deepEqual(missing, []);
});

// A rebuild with a failed section is not saved, so the old copy would otherwise
// be served for as long as that section keeps failing.
test("a feed copy older than the cap is not served: the viewer gets the live result", async () => {
  const { withSnapshot } = await lib("src/api/lib/snapshot.ts");
  const read = (db, compute) => {
    const background = [];
    const c = { env: {}, executionCtx: { waitUntil: (p) => background.push(p) } };
    return withSnapshot(db, { tableName: "dashboard_feed_snapshot", sourceTables: ["sales_orders"] }, "org1", compute, "prototype:v1", c, {
      staleWhileRevalidate: true,
      maxAgeMs: 60_000,
      maxStaleMs: 3 * DAY_MS,
      shouldStore: (d) => d.built !== "partial",
    }).then(async (data) => (await Promise.all(background), data.built));
  };
  const db = makeDb();
  await read(db, async () => ({ built: "good" }));
  aDayPasses(db);
  assert.equal(await read(db, async () => ({ built: "partial" })), "good", "a day old: still shown");
  for (let i = 0; i < 3; i++) aDayPasses(db);
  assert.equal(await read(db, async () => ({ built: "partial" })), "partial", "over the cap: the failure is visible");
  assert.match(readFileSync("src/api/routes/dashboard-prototype.ts", "utf8"), /maxStaleMs: FEED_MAX_STALE_MS/);
  // A past month barely moves, so it keeps its copy however old.
  assert.match(readFileSync("src/api/routes/dashboard-overview.ts", "utf8"), /maxStaleMs: isPastMonth \? undefined : FEED_MAX_STALE_MS/);
});
