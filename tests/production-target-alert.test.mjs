// Missed daily production target alert (owner 2026-11-30): the last working
// day before today alerts when its Upholstery value (Bedframe + Sofa + Other)
// is under its month's average per working day — the card's dashed line.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
try { register("tsx/esm", pathToFileURL("./")); } catch {}
const m = await import(pathToFileURL(resolve(process.cwd(), "src/api/lib/production-target-alert.ts")).href);
const read = (p) => readFileSync(resolve(process.cwd(), p), "utf8").replace(/\r\n/g, "\n");

const up = (date, category, totalSen) => ({ deptCode: "UPHOLSTERY", date, category, totalSen });
const dept = (date, totalSen) => ({ deptCode: "FAB_CUT", date, category: "SOFA", totalSen });

test("alerts on the last working day when it ends under the month's average per working day", () => {
  const rows = [up("2026-11-02", "SOFA", 2_000_000), up("2026-11-03", "BEDFRAME", 1_000_000), up("2026-11-04", "SOFA", 300_000), up("2026-11-04", "BEDFRAME", 200_000), up("2026-11-04", "ACCESSORY", 100_000)];
  const a = m.missedTargetDay(rows, "2026-11-05");
  // average over 2, 3, 4 Nov = (20,000 + 10,000 + 6,000) / 3 = RM 12,000
  assert.deepEqual(a, { day: "2026-11-04", totalSen: 600_000, avgSen: 1_200_000, bedframeSen: 200_000, sofaSen: 300_000, otherSen: 100_000 });
});

test("no alert when the last working day reached the average", () => {
  const rows = [up("2026-11-02", "SOFA", 1_000_000), up("2026-11-03", "SOFA", 2_000_000)];
  assert.equal(m.missedTargetDay(rows, "2026-11-04"), null);
});

test("today never counts, and idle days (Sunday, holidays) are skipped back to the last working day", () => {
  const rows = [up("2026-11-06", "SOFA", 2_000_000), up("2026-11-07", "SOFA", 500_000), up("2026-11-09", "SOFA", 100)];
  const a = m.missedTargetDay(rows, "2026-11-09"); // Monday: today left out, Sunday 8th idle
  assert.equal(a.day, "2026-11-07");
  assert.equal(a.avgSen, 1_250_000);
});

test("a day only other departments worked counts as a working day with RM 0 production", () => {
  const rows = [up("2026-11-02", "SOFA", 1_000_000), dept("2026-11-03", 50_000)];
  const a = m.missedTargetDay(rows, "2026-11-04");
  assert.equal(a.day, "2026-11-03");
  assert.equal(a.totalSen, 0);
  assert.equal(a.avgSen, 500_000);
});

test("the average uses only the missed day's own month, up to that day", () => {
  const rows = [up("2026-10-31", "SOFA", 9_000_000), up("2026-11-02", "SOFA", 1_000_000), up("2026-11-03", "SOFA", 500_000)];
  const a = m.missedTargetDay(rows, "2026-11-04");
  assert.equal(a.avgSen, 750_000, "31 Oct is not in November's average");
});

test("the read window starts on the 1st of the month a month back (a long holiday still reaches the last working day's month)", () => {
  assert.equal(m.missedTargetFrom("2026-11-30"), "2026-10-01");
  assert.equal(m.missedTargetFrom("2026-12-02"), "2026-11-01");
});

test("compares with the rounded average, so a fraction of a sen never alerts", () => {
  const rows = [up("2026-11-02", "SOFA", 100), up("2026-11-03", "SOFA", 101), up("2026-11-04", "SOFA", 100)];
  assert.equal(m.missedTargetDay(rows, "2026-11-05"), null, "day 100 sen vs average 100.33 sen: rounds to 100, so no alert");
});

test("routes share the card's gate, record seen per user, and the modal is in both shells", () => {
  const api = read("src/api/routes/dashboard-overview.ts");
  const get = api.slice(api.indexOf('app.get("/missed-target"'), api.indexOf('app.post("/missed-target/seen"'));
  const post = api.slice(api.indexOf('app.post("/missed-target/seen"'));
  for (const r of [get, post]) assert.match(r, /requireReadOrDashboardTab\(c, "dashboard", "operations"\)/);
  assert.match(get, /production_target_alert_seen WHERE org_id = \? AND user_id = \? AND day = \?/);
  assert.match(post, /ensureTargetAlertSeenTable\(db\);\n\s+await db/, "table self-applied before the write");
  assert.match(post, /day >= myTodayISO\(\)/, "only a past day can be marked seen");
  const ui = read("src/pages/dashboards/MissedTargetAlert.tsx");
  assert.match(ui, /pushEscape\(/, "Esc goes through the shared stack");
  assert.match(read("src/layouts/DashboardLayout.tsx"), /<MissedTargetAlert \/>/);
  assert.match(read("src/pages/m/MobileLayout.tsx"), /<MissedTargetAlert \/>/);
});
