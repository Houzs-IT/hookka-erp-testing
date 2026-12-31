// BUG-2026-09-23-184 — after a deploy, open tabs stayed on old code. The
// dashboard's one-shot "Reload?" prompt, once dismissed, never asked again,
// and the phone layout (/m) never checked for a new deploy at all. So a
// deployed fix (e.g. a pricing fix) silently didn't reach those operators.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const hook = readFileSync("src/lib/use-version-check.ts", "utf8");

test("a new deploy reloads on the next page change (never mid-form)", () => {
  assert.match(hook, /export function useAutoUpdateOnNavigate/);
  assert.match(
    hook,
    /useEffect\(\(\) => \{\s*if \(staleRef\.current\) reload\(\);\s*\}, \[pathname\]\);/,
  );
});

test("the poll isn't restarted by an inline callback", () => {
  assert.match(hook, /\}, \[intervalMs\]\);/);
  assert.match(hook, /onNewVersionRef\.current\(\)/);
});

// HK-0146 — the dashboard's "Reload for new version?" dialog popped up on
// every deploy and blocked work. A small bar is enough: the reload happens by itself.
test("a new deploy shows a small bar, not a blocking reload dialog", () => {
  const layout = readFileSync("src/layouts/DashboardLayout.tsx", "utf8");
  assert.match(layout, /<NewVersionBar \/>/);
  assert.doesNotMatch(layout, /Reload for new version\?/);
  assert.doesNotMatch(layout, /useConfirm/);
  const bar = readFileSync("src/components/new-version-bar.tsx", "utf8");
  assert.match(bar, /role="status"/);
  assert.doesNotMatch(bar, /aria-modal|role="dialog"/);
});

test("every app shell picks up a new deploy", () => {
  // The worker portal too: it used to reload at once, also in the middle of a punch or a scan. How it
  // waits for a quiet moment is in worker-saved-copies.test.mjs.
  for (const f of ["src/layouts/DashboardLayout.tsx", "src/pages/m/MobileLayout.tsx", "src/layouts/WorkerLayout.tsx"]) {
    assert.match(readFileSync(f, "utf8"), /useAutoUpdateOnNavigate\(/, f);
  }
});
