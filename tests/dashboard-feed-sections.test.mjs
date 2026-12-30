// dashboard-feed-sections.test.mjs — BUG-2026-12-24-862: the phone Home asks
// GET /api/dashboard/prototype for only the sections it shows (?sections=), and
// since D-1 every dashboard tab does, on the desktop and on the phone.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import * as urls from "../src/lib/dashboard-feed-urls.ts";
import { pickFeedSections } from "../src/api/lib/dashboard-feed-sections.ts";

const feed = () => ({
  success: true,
  meta: { monthsWithSales: ["2026-12"] },
  availability: { sales: { live: true } },
  sales: { byDay: [{ date: "2026-12-24" }] },
  delivery: { fleet: [] },
  purchase: { register: [] },
  employee: null,
});

// ---- the slice --------------------------------------------------------------
test("no sections asked = the feed itself, untouched", () => {
  const f = feed();
  assert.equal(pickFeedSections(f, undefined), f);
  assert.equal(pickFeedSections(f, ""), f);
  assert.equal(pickFeedSections(f, " , "), f);
});

test("only the named sections come back, beside the envelope", () => {
  assert.deepEqual(pickFeedSections(feed(), "sales, employee"), {
    success: true,
    meta: { monthsWithSales: ["2026-12"] },
    availability: { sales: { live: true } },
    sales: { byDay: [{ date: "2026-12-24" }] },
    employee: null,
  });
});

test("a stale flag always rides along; unknown names are ignored", () => {
  const stale = { builtFrom: "a", sourceMax: null };
  assert.deepEqual(pickFeedSections({ ...feed(), stale }, "nope,__proto__,delivery"), {
    success: true,
    meta: { monthsWithSales: ["2026-12"] },
    availability: { sales: { live: true } },
    delivery: { fleet: [] },
    stale,
  });
});

// ---- who asks for what ------------------------------------------------------
const SECTION_KEYS = ["sales", "delivery", "purchase", "production", "lim", "inventory", "service", "employee", "summary"];
const ENVELOPE_KEYS = ["success", "meta", "availability", "stale"];
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const code = (p) => src(p).replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
const asked = (name) => (new URL(urls[name], "http://x").searchParams.get("sections") ?? "").split(",");
const URL_NAMES = Object.keys(urls).filter((n) => n !== "DASHBOARD_FEED_URL");

// Every file under src/pages that names a feed URL, found by looking, so a new reader cannot be left out.
const readers = readdirSync(new URL("../src/pages", import.meta.url), { recursive: true })
  .map((f) => `src/pages/${String(f).replaceAll("\\", "/")}`)
  .filter((f) => /\.tsx?$/.test(f) && /\buseCachedJson\b/.test(src(f)) && /\b[A-Z]+_FEED_URL\b/.test(code(f)));
const READ = new RegExp(`\\b(?:data|feed|proto)\\??\\.(?:data\\??\\.)?(${[...ENVELOPE_KEYS, ...SECTION_KEYS].join("|")})\\b`, "g");
const readBy = (file) => new Set([...code(file).matchAll(READ)].map((m) => m[1]));
const urlsOf = (file) => URL_NAMES.filter((n) => new RegExp(`\\b${n}\\b`).test(code(file)));

test("every feed URL is the feed route with real section names, and none asks for all of them", () => {
  for (const n of URL_NAMES) {
    assert.equal(urls[n].split("?")[0], urls.DASHBOARD_FEED_URL, n);
    assert.ok(asked(n).length > 0 && asked(n).every((s) => SECTION_KEYS.includes(s)), `${n}: ${asked(n)}`);
  }
  assert.deepEqual(asked("SUMMARY_FEED_URL"), ["summary"], "the shell and the tiles take the small answer only");
});

test("every reader of the feed is found, on the desktop and on the phone", () => {
  for (const f of [
    "src/pages/dashboards/dashboard-prototype.tsx", "src/pages/dashboards/use-problem-tiles.ts", "src/pages/dashboards/ProblemsStrip.tsx",
    "src/pages/dashboards/SalesOrdersView.tsx", "src/pages/dashboards/OperationsView.tsx", "src/pages/dashboards/ProductionDailyPanels.tsx",
    "src/pages/dashboards/EmployeesDashboard.tsx", "src/pages/dashboards/EmployeesView.tsx", "src/pages/dashboards/ServiceView.tsx",
    "src/pages/dashboards/AllOverviewView.tsx",
    ...["HomeDashboard.tsx", "home-data.ts", "HomeSalesOverdue.tsx", "HomeSalesUpcoming.tsx", "ops-data.ts", "emp-data.ts", "hooks.ts"].map((f) => `src/pages/m/screens/dashboard/${f}`),
  ]) assert.ok(readers.includes(f), f);
});

test("a reader asks for every section it reads", () => {
  const missing = [];
  for (const file of readers) {
    const got = new Set(urlsOf(file).flatMap(asked));
    for (const key of readBy(file)) {
      if (!ENVELOPE_KEYS.includes(key) && !got.has(key)) missing.push(`${file} reads ${key}`);
    }
  }
  assert.deepEqual(missing, []);
});

test("no section is downloaded that nobody with that URL reads", () => {
  for (const n of URL_NAMES) {
    const used = new Set(readers.filter((f) => urlsOf(f).includes(n)).flatMap((f) => [...readBy(f)]));
    assert.deepEqual(asked(n).filter((s) => !used.has(s)), [], n);
  }
});

test("no page reads the whole feed, and clearing it clears every cut of it", () => {
  const all = readdirSync(new URL("../src", import.meta.url), { recursive: true }).map((f) => `src/${String(f).replaceAll("\\", "/")}`)
    .filter((f) => /\.tsx?$/.test(f) && !f.startsWith("src/api/"));
  for (const f of all) {
    const c = code(f);
    assert.doesNotMatch(c, /useCachedJson(?:<[^(]*>)?\(\s*(?:"\/api\/dashboard\/prototype"|DASHBOARD_FEED_URL)/, f);
    assert.doesNotMatch(c, /invalidateCache\(\s*(?:"\/api\/dashboard\/prototype"|DASHBOARD_FEED_URL)/, `${f}: an exact clear misses ?sections=`);
  }
  assert.match(src("src/pages/dashboards/ServiceApprovalsPanel.tsx"), /invalidateCachePrefix\(DASHBOARD_FEED_URL\)/);
});

test("the phone Home still drops the service tile, and its warm-up asks for what Sales opens on", () => {
  assert.match(src("src/pages/m/screens/dashboard/HomeDashboard.tsx"), /useProblemTiles\(allowed\)\.filter\(\(t\) => t\.key !== "svc"\)/);
  assert.match(src("src/pages/m/lib/preload.ts"), /SUMMARY_FEED_URL,\s*SALES_FEED_URL,/);
});
