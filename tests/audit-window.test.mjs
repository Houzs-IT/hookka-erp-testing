// audit_events.ts is text in several shapes. The condition an index can use must
// never leave out a row the exact time test keeps.
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { sqliteD1 } from "./_sqlite-d1.mjs";
import { auditTsNear } from "../src/api/lib/audit-window.ts";
import auditEvents from "../src/api/routes/audit-events.ts";
import adminHealth from "../src/api/routes/admin-health.ts";

const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
/** The same moment as every writer, database setting and import could have written it. */
const shapes = (ms) => [
  iso(ms),
  iso(ms).slice(0, 19) + "Z",
  iso(ms).slice(0, 19),
  iso(ms).slice(0, 19).replace("T", " "),
  iso(ms).replace("T", " ").replace("Z", "+00"),
  ...[-12, -5, 8, 14].map((h) => `${iso(ms + h * HOUR).slice(0, 23).replace("T", " ")}${h < 0 ? "-" : "+"}${String(Math.abs(h)).padStart(2, "0")}`),
];

test("no moment inside the window is left out, whatever shape it was written in", () => {
  let n = 0;
  for (let d = 0; d < 400; d += 3) {
    const from = Date.UTC(2024, 11, 20) + d * 24 * HOUR + (d % 24) * HOUR;
    const to = from + (1 + (d % 45)) * 24 * HOUR;
    const [lo, hi] = auditTsNear(iso(from), iso(to)).binds;
    for (const ms of [from, from + 1, from + HOUR, (from + to) / 2, to - HOUR, to - 1]) {
      for (const text of shapes(ms)) {
        assert.ok(text >= lo && text < hi, `${text} is in ${iso(from)} to ${iso(to)}`);
        n++;
      }
    }
    assert.ok(Date.parse(hi) - Date.parse(lo) <= to - from + 4 * 24 * HOUR, "and not much more than the window is read");
  }
  assert.ok(n > 5000);
  assert.deepEqual(auditTsNear(Date.UTC(2025, 0, 1)), { sql: "ts >= ?", binds: ["2024-12-31"] });
});

function appOver(DB) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    for (const [k, v] of Object.entries({ DB, orgId: "hookka", userId: "u-1", userRole: "SUPER_ADMIN" })) c.set(k, v);
    await next();
  });
  app.route("/audit-events", auditEvents);
  app.route("/health", adminHealth);
  return async (path) => {
    const res = await app.request(path, undefined, {});
    assert.equal(res.status, 200, await res.clone().text());
    return res.json();
  };
}

test("every reader that turns ts into a time gives the index a condition too", async () => {
  const asked = [];
  const statement = (sql) => {
    const st = {
      bind: (...args) => (asked.push({ sql, args }), st),
      all: async () => ({ results: /AS n FROM audit_events[\s\S]*GROUP BY resource$/.test(sql) ? [{ resource: "sales-orders", n: 1 }] : [] }),
      first: async () => null,
    };
    return st;
  };
  const get = appOver({ prepare: statement });
  for (const path of ["/audit-events/feed?mode=summary&days=30", "/audit-events/feed?mode=feed&from=2025-03-01&to=2025-03-02", "/health/audit-feed?range=7d&action=update", "/health/security-events?range=90d"]) await get(path);
  const reads = asked.filter((a) => /FROM audit_events/.test(a.sql));
  assert.equal(reads.length, 5 + 2 + 1 + 1);
  for (const { sql, args } of reads) {
    assert.match(sql, /AND ts >= \?[\s\S]*AND ts::timestamptz/);
    assert.equal((sql.match(/\?/g) ?? []).length, args.length);
  }
  assert.deepEqual(reads[5].args.slice(0, 5), ["hookka", "2025-02-27", "2025-03-04", "2025-02-28T16:00:00.000Z", "2025-03-02T16:00:00.000Z"]);
});

test("the change log of a day holds exactly that Malaysia day's rows", { skip: process.env.PG_TEST_URL ? false : "::timestamptz needs Postgres (npm run test:pg)" }, async () => {
  const start = Date.parse("2025-03-05T00:00:00+08:00");
  const rows = [];
  for (const [name, ms] of [["before", start - 1000], ["first", start], ["noon", start + 12 * HOUR], ["last", start + 24 * HOUR - 1000], ["after", start + 24 * HOUR]]) {
    shapes(ms).forEach((ts, i) => rows.push({ id: `${name}-${i}`, resource: "sales-orders", resourceId: "so-1", action: "update", source: "ui", orgId: "hookka", ts }));
  }
  const { DB } = sqliteD1("CREATE TABLE audit_events (id TEXT, actorUserId TEXT, actorUserName TEXT, actorRole TEXT, resource TEXT, resourceId TEXT, action TEXT, beforeJson TEXT, afterJson TEXT, source TEXT, ipAddress TEXT, userAgent TEXT, ts TEXT, orgId TEXT)", { audit_events: rows });
  const get = appOver(DB);
  const day = await get("/audit-events/feed?mode=feed&from=2025-03-05&to=2025-03-05&limit=500");
  const want = rows.map((r) => r.id).filter((id) => /^(first|noon|last)-/.test(id));
  // The two shapes without an offset are read in the database's own time zone.
  const sure = (id) => !/-[23]$/.test(id);
  assert.deepEqual(day.data.map((r) => r.id).filter(sure).sort(), want.filter(sure).sort());
});
