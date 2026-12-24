// dashboard-feed-sections.test.mjs — BUG-2026-12-24-862: the phone Home asks
// GET /api/dashboard/prototype for only the sections it shows (?sections=).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { pickFeedSections } from "../src/api/lib/dashboard-feed-sections.ts";
import { DASHBOARD_FEED_URL, HOME_FEED_URL } from "../src/pages/m/screens/dashboard/types.ts";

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

// ---- the phone's URL --------------------------------------------------------
const SECTION_KEYS = ["sales", "delivery", "purchase", "production", "lim", "inventory", "service", "employee"];
const ENVELOPE_KEYS = ["success", "meta", "availability", "stale"];
const DASH = "src/pages/m/screens/dashboard";
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
// These two sit beside a desktop view that downloads the whole feed, so they share its URL.
const FULL_FEED_READERS = ["DashboardScreen.tsx", "hooks.ts"];
const homeReaders = [
  ...readdirSync(new URL(`../${DASH}`, import.meta.url))
    .filter((f) => /\.tsx?$/.test(f) && !FULL_FEED_READERS.includes(f))
    .map((f) => `${DASH}/${f}`),
  "src/pages/dashboards/use-problem-tiles.ts",
];
const READ = new RegExp(`\\b(?:data|feed)\\??\\.(${[...ENVELOPE_KEYS, ...SECTION_KEYS].join("|")})\\b`, "g");
const readBy = (file) => new Set([...src(file).matchAll(READ)].map((m) => m[1]));

const asked = (new URL(HOME_FEED_URL, "http://x").searchParams.get("sections") ?? "").split(",");

test("the Home feed URL is the feed route with a sections list of real section names", () => {
  assert.equal(HOME_FEED_URL.split("?")[0], DASHBOARD_FEED_URL);
  assert.ok(asked.length > 0 && asked.every((s) => SECTION_KEYS.includes(s)), `sections=${asked}`);
  assert.ok(asked.length < SECTION_KEYS.length, "asking for every section is the whole feed again");
});

test("every feed section a Home reader touches is in the Home feed URL", () => {
  const missing = [];
  const used = new Set();
  for (const file of homeReaders) {
    for (const key of readBy(file)) {
      // The shared tiles hook also builds the desktop's service tile; the Home drops it (asserted below).
      if (key === "service" && file.endsWith("use-problem-tiles.ts")) continue;
      used.add(key);
      if (!ENVELOPE_KEYS.includes(key) && !asked.includes(key)) missing.push(`${file} reads ${key}`);
    }
  }
  assert.deepEqual(missing, []);
  assert.deepEqual(asked.filter((s) => !used.has(s)), [], "a section nobody on the Home reads is still downloaded");
  assert.match(src(`${DASH}/HomeDashboard.tsx`), /useProblemTiles\(allowed, HOME_FEED_URL\)\.filter\(\(t\) => t\.key !== "svc"\)/);
});

test("the Home readers and the preload share the one URL constant", () => {
  for (const f of ["HomeDashboard.tsx", "home-data.ts", "HomeSalesOverdue.tsx", "HomeSalesUpcoming.tsx", "ops-data.ts", "emp-data.ts"]) {
    assert.match(src(`${DASH}/${f}`), /\bHOME_FEED_URL\b/, f);
  }
  assert.match(src("src/pages/m/lib/preload.ts"), /\bHOME_FEED_URL,/);
  for (const f of [...homeReaders.filter((p) => p.startsWith(DASH) && !p.endsWith("/types.ts")), "src/pages/m/lib/preload.ts"]) {
    assert.ok(!src(f).includes('"/api/dashboard/prototype"'), `${f} spells the whole-feed URL out`);
  }
});

test("the desktop tiles strip still reads the whole feed", () => {
  assert.match(src("src/pages/dashboards/use-problem-tiles.ts"), /feedUrl = "\/api\/dashboard\/prototype"/);
  assert.match(src("src/pages/dashboards/ProblemsStrip.tsx"), /useProblemTiles\(visibleTabs\)/);
});
