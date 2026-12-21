// ---------------------------------------------------------------------------
// do-editor-wide.test.mjs — owner 2026-12-21: editing a DO from its full page
// opened a narrow panel with a squashed line table, and the columns could not be
// adjusted. The editor is now full width, every column can be dragged, and Save /
// Cancel return to the page it was opened from. (Drag and reset checked in a
// browser.)
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("the editor uses the whole screen and goes back to the DO page", () => {
  assert.match(read("components/ui/document-detail-drawer.tsx"), /wide \? "max-w-none" : "max-w-5xl"/);
  const page = read("pages/delivery/index.tsx");
  assert.match(page, /wide=\{editMode\}/);
  assert.match(page, /returnToDoRef\.current = row\.id;/);
  assert.match(page, /const cancelEditMode = \(\) => \{\n\s+leaveEditorToPage\(\);/);
  assert.match(page, /fetchData\(\);\n\s+leaveEditorToPage\(\);/);
});

test("every line column has a resizer and a remembered width", () => {
  const page = read("pages/delivery/index.tsx");
  for (const k of ["no", "soId", "custPo", "custSo", "custRef", "code", "name", "spec", "qty", "m3", "rack"]) assert.ok(page.includes(`{resizer("${k}")}`), k);
  assert.match(page, /useColumnWidths\("hookka\.do-lines\.widths", DO_LINE_WIDTHS\)/);
  assert.match(read("lib/use-column-widths.ts"), /localStorage\.setItem\(storageKey/);
});
