// BUG-2026-12-01-640: the mobile shell must fit every screen width, from a 280px Z Fold cover
// screen to an iPad. Pins the four parts of the fix so none regresses on its own:
//   1. one paper background on the isolated outer box, none on the shell (so a screen's
//      zIndex -1 backdrop shows, and paints UNDER the tablet rail, not over it);
//   2. the phone column is no longer a fixed 414px;
//   3. the bottom bar is as wide as the content column;
//   4. Home's grids and period row fit at 280px, and below 280px the page scrolls, not clips.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../src/pages/m/${p}`, import.meta.url), "utf8");
const layout = read("MobileLayout.tsx");
const theme = read("theme.ts");
const tabBar = read("components/BottomTabBar.tsx");
const home = read("screens/dashboard/HomeDashboard.tsx");
const salesA = read("screens/dashboard/HomeSalesA.tsx");

// The two nested shell boxes: the outer (safe-area) box, then the measured shell (ref={shellRef}).
const shellStart = layout.indexOf("ref={shellRef}");
const outerBox = layout.slice(layout.lastIndexOf("<div", layout.lastIndexOf("<div", shellStart) - 1), shellStart);
const shellBox = layout.slice(shellStart, layout.indexOf("}}", shellStart));

// An isolating box trapped every sheet under the full-screen forms portalled into body, so the paper is its own layer.
test("the paper is a fixed layer behind screen backdrops, and the outer box makes no stacking context", () => {
  assert.match(outerBox, /position: "fixed", inset: 0, zIndex: -2, pointerEvents: "none", backgroundColor: M\.paper/);
  assert.equal(outerBox.match(/backgroundColor/g).length, 1, "the paper layer is the one background");
  assert.doesNotMatch(outerBox, /isolation:|transform:/);
});

test("the measured shell has no background of its own and a 280px floor", () => {
  assert.doesNotMatch(shellBox, /background/, "a shell background would hide the zIndex -1 backdrop");
  assert.match(shellBox, /minWidth: 280/);
});

test("Home's full-screen glow sits under the rail (zIndex -1), not over it", () => {
  assert.match(home, /position: "fixed", inset: 0, zIndex: -1, pointerEvents: "none", background: `\$\{PAGE_BG\}/);
});

test("the phone column is wider than the old fixed 414px", () => {
  const w = Number(theme.match(/export const M_MAX_WIDTH = (\d+);/)?.[1]);
  assert.ok(w >= 600, `M_MAX_WIDTH is ${w}`);
});

test("the bottom bar width follows the content column", () => {
  assert.match(tabBar, /maxWidth: `calc\(\$\{M_MAX_WIDTH\}px - 2 \* \$\{M_TAB_BAR\.side\}\)`/);
  assert.doesNotMatch(tabBar, /maxWidth: 560/);
});

test("Home grids drop to one column on very narrow phones; the period row wraps", () => {
  assert.match(home, /"repeat\(auto-fit,minmax\(150px,1fr\)\)"/, "Today's problems tiles");
  assert.match(salesA, /"repeat\(auto-fit,minmax\(140px,1fr\)\)"/, "Sales totals cards");
  assert.match(home, /display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8/);
  assert.match(home, /gap: 2, marginLeft: "auto"/, "period picker right-aligns when it wraps");
});
