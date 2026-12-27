// What an app store reviewer may not find in the phone screens: a "coming soon"
// card, a form that never saves, and the desktop site on an iPad.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../src/pages/${p}`, import.meta.url), "utf8");

test("the dashboard picker lists built views only", () => {
  const src = read("m/screens/dashboard/HomeDashboard.tsx");
  assert.match(src, /DASHBOARD_VIEWS\.filter\(\(v\) => v\.built && allowed\.includes\(v\.key\)\)/);
  assert.doesNotMatch(src, />Coming soon</);
});

test("Stock In/Out is not offered on the phone while it cannot save", () => {
  const src = read("m/screens/WarehouseScreen.tsx");
  assert.match(src, /const SHOW_STOCK_IO: boolean = false;/);
  assert.match(src, /\.\.\.\(SHOW_STOCK_IO \? \[\{ key: "io"/);
  assert.match(src, /canStockIn=\{SHOW_STOCK_IO && canStockIn\}/);
  assert.match(src, /canStockOut=\{SHOW_STOCK_IO && canStockOut\}/);
});

test("meetings offer no WhatsApp placeholder", () => {
  for (const f of ["MeetingEditor.tsx", "MeetingsSections.tsx"]) assert.doesNotMatch(read(`m/screens/comms/meetings/${f}`), /WhatsApp|[Cc]oming soon/);
});

test("the store app lands on the phone screens after sign-in, iPad included", () => {
  assert.match(read("login.tsx"), /if \(explicit\) return explicit;\n(\s*\/\/.*\n)*\s*if \(isNativeApp\(\)\) return "\/m";/);
});
