// SMALLS-1: small experience fixes, one guard each.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("phone production job-card lines show no Progress: a job card has no such field", () => {
  const api = read("src/api/routes/production-orders/_helpers.ts");
  const card = api.slice(api.indexOf("export type MinimalJobCardOut = {"));
  assert.doesNotMatch(card.slice(0, card.indexOf("\n};")), /^\s*progress\??:/m);
  const phone = read("src/pages/m/config/modules.ts");
  assert.doesNotMatch(phone, /num\(jc, "progress"\)/);
});

test("Pending Delivery is READY_TO_SHIP only: the combined tile and the SHIPPED cards have their own words", () => {
  for (const f of ["src/pages/dashboard-b/index.tsx", "src/pages/dashboards/DashboardWidgets.tsx", "src/pages/m/screens/Home.tsx"]) {
    assert.doesNotMatch(read(f), /(label=|label: |title: |tile\()"Pending Delivery/, f);
    assert.match(read(f), /Made, Not Yet Delivered/, f);
  }
  for (const f of ["src/pages/sales/index.tsx", "src/pages/consignment/index.tsx"]) {
    assert.doesNotMatch(read(f), />Pending Delivery<\/p>/, f);
  }
  assert.match(read("src/lib/status-labels.ts"), /READY_TO_SHIP: "Pending Delivery"/);
});

test("sales list: a row click opens the order, only the checkbox selects", () => {
  const src = read("src/pages/sales/index.tsx");
  assert.match(src, /onRowClick=\{\(row\) => navigate\(`\$\{basePath\}\/\$\{row\.id\}`\)\}/);
  assert.match(src, /selectable\n\s+checkboxSelectOnly\n/);
});

test("Production Tracking counts the departments instead of saying 8", () => {
  assert.match(read("src/pages/production/index.tsx"), /across all \{DEPARTMENTS\.length\} departments/);
});

test("capacity cards write an empty load as 0h, not a dash", () => {
  const src = read("src/pages/planning/index.tsx");
  assert.doesNotMatch(src, /\{formatHours\(dept\.(sofaScopeLoad|bfScopeLoad|pastAvgMinutes|futureAvgMinutes)\)\}/);
});

test("leg and special-order chips are not coloured as warnings", () => {
  assert.doesNotMatch(read("src/pages/sales/detail.tsx"), /bg-\[#(FAEFCB|F9E1DA)\][^"]*">(Leg |\{specialWords)/);
  // fixed text on the fixed tint: a theme variable turns light on light in dark mode
  const phone = read("src/pages/m/screens/SalesOrderDetail.tsx");
  for (const k of ["leg", "special"]) assert.match(phone, new RegExp(`${k}: \\{ bg: "#F0EAD8", fg: "#6B5C32" \\}`));
});

test("empty date cells on the department sheet say + date", () => {
  const src = read("src/pages/production/index.tsx");
  assert.match(src, /placeholder = "\+ date"/);
  assert.doesNotMatch(src, /: "—.Set.—"/);
});
