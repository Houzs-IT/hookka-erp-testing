// ---------------------------------------------------------------------------
// label-print-no-blank.test.mjs — owner 2026-12-21: "为什么两个sticker？出来一张
// 浪费了". The sticker print hid the app with `visibility: hidden`, which keeps
// its height, so the printer fed a blank label. labelPrintCss removes everything
// else from the page instead (checked in headless Chrome: 1 / 3 / 12 stickers
// printed as 1 / 3 / 12 pages).
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { labelPrintCss } = await import("../src/lib/label-print-css.ts");

test("everything but the sticker container and its ancestors is removed, not just made invisible", () => {
  const css = labelPrintCss("batch-fg-print", "100mm");
  assert.match(css, /body \*:not\(:has\(#batch-fg-print\)\):not\(#batch-fg-print\):not\(#batch-fg-print \*\) \{ display: none !important; \}/);
  assert.match(css, /body \*:has\(#batch-fg-print\) \{[^}]*height: auto !important;[^}]*overflow: visible !important;/);
  assert.match(css, /#batch-fg-print \{ display: block !important; width: 100mm !important;/);
  assert.ok(!/visibility/.test(css));
});

test("both sticker print blocks use it, and neither hides by visibility any more", () => {
  const src = readFileSync(new URL("../src/pages/production/index.tsx", import.meta.url), "utf8");
  assert.match(src, /labelPrintCss\("batch-jobcard-print"/);
  assert.match(src, /labelPrintCss\("batch-fg-print", "100mm"\)/);
  assert.ok(!/body \* \{ visibility: hidden !important; \}/.test(src));
});
