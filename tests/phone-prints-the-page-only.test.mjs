// A computer page printed from the phone: only the page goes on paper. The title bar took 65 px of the
// first sheet, so the Board Report's cover (a full A4 page) moved to the second one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../src/pages/m/${p}`, import.meta.url), "utf8");

test("the phone's own bars and spacing stay off the paper", () => {
  const print = read("phone-print.css").split("@media print")[1] ?? "";
  assert.match(print, /\[data-mobile-content\] \{ padding: 0 !important; max-width: none !important; \}/);
  assert.match(print, /\[data-mobile-content\] > :not\(\[data-full-page\]\), .*\[data-mobile-content\] ~ \*, .*\[data-left-rail\] \{ display: none !important; \}/);
  assert.match(print, /\[data-full-page\] \{ padding: 0 !important; overflow: visible !important;/);
  // The marks those rules look for are where they are expected.
  assert.match(read("components/LeftRail.tsx"), /<nav\s+data-left-rail/);
  assert.match(read("components/FullPageFrame.tsx"), /import "\.\.\/phone-print\.css"/);
  assert.match(read("components/FullPageFrame.tsx"), /setAttribute\("data-phone-full-page"/);
  assert.match(read("MobileLayout.tsx"), /data-mobile-content/);
});
