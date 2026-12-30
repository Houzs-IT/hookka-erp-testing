// One stacking ladder for /m: full-screen page or form (55) < shared Sheet (60) < dialogs, viewers, toasts.
// A picker or confirm must open ABOVE the form it was opened from, wherever each of them is mounted.
// Source checks: they pin the arithmetic and the wiring, not how it looks on a device.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = (p) => readFileSync(new URL(`../src/pages/m/${p}`, import.meta.url), "utf8");
const sheetZ = Number(src("components/Sheet.tsx").match(/zIndex: (\d+)/)[1]);

// The z-index on the line that draws the full-screen layer of one exported component.
function layerZ(file, component) {
  const s = src(file);
  const at = s.indexOf(`function ${component}(`);
  assert.ok(at >= 0, `${component} not found in ${file}`);
  const m = s.slice(at).match(/position: "fixed", inset: 0, zIndex: (\d+)/);
  assert.ok(m, `${component}: no full-screen layer found`);
  return Number(m[1]);
}

for (const [file, component] of [
  ["screens/procurement/parts.tsx", "FullScreenForm"],
  ["screens/finance/fin-overlay.tsx", "FinPage"],
  ["screens/threepl/tpl-kit.tsx", "TplPage"],
  ["screens/suppliers/sup-kit.tsx", "FormPage"],
]) {
  test(`a sheet opens above the full-screen ${component}`, () => {
    assert.ok(layerZ(file, component) < sheetZ, `${component} must sit below the Sheet (${sheetZ})`);
  });
}

test("the /m shell makes no stacking context, so an in-shell sheet can rise above a form portalled to <body>", () => {
  const layout = src("MobileLayout.tsx");
  const shell = layout.slice(layout.indexOf("<NavDrawerProvider"), layout.indexOf("data-mobile-content"));
  assert.ok(shell.length > 0);
  for (const trap of [/isolation:/, /transform:/, /\bfilter:/, /willChange:/, /contain:/]) assert.doesNotMatch(shell, trap);
  // The paper stays under the Home glow (zIndex -1).
  assert.match(shell, /zIndex: -2, pointerEvents: "none", backgroundColor: M\.paper/);
});

test("a sheet does not take the focus back each time its caller renders (typing in a picker's search box)", () => {
  const sheet = src("components/Sheet.tsx");
  assert.match(sheet, /\}, \[open, leave\]\);/);
  assert.match(sheet, /\}, \[confirm\]\);/); // `leave` stays the same function between renders
  assert.doesNotMatch(sheet, /\[open, onClose\]/);
});

test("phone Back closes a picker opened from a new purchase order or invoice, not the page", () => {
  for (const file of ["PoForm", "PiForm"]) {
    const sheets = src(`screens/procurement/${file}.tsx`).match(/<Sheet open=.*$/gm) ?? [];
    assert.ok(sheets.length > 0, `${file}: no sheet found`);
    for (const line of sheets) assert.match(line, / backToClose>/, `${file}: ${line}`);
  }
});
