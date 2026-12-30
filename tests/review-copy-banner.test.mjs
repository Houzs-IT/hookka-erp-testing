// The "Store review copy" strip is fixed over the top of the page: /worker and /m must leave room for it, and
// nothing may move where there is no review copy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const read = (f) => readFileSync(f, "utf8");
const under = (dir) => readdirSync(dir, { recursive: true }).filter((f) => /\.(tsx?|css)$/.test(f)).map((f) => `${dir}/${f}`);

test("the room is set only while the strip is shown, and given back after", () => {
  const src = read("src/components/review-copy-banner.tsx");
  const effect = src.slice(src.indexOf("useLayoutEffect(() => {"), src.indexOf("}, [show]);"));
  assert.match(effect, /if \(!show\) return;/);
  for (const name of ["--review-strip", "--review-cover"]) {
    assert.ok(effect.includes(`setProperty("${name}"`), `${name} is set`);
    assert.ok(effect.includes(`removeProperty("${name}"`), `${name} is removed`);
  }
  assert.match(effect, /"--review-cover", "calc\(env\(safe-area-inset-top, 0px\) \+ 16px\)"/);
});

test("the worker header starts below the strip and stays there on scroll; without a strip both are 0", () => {
  const src = read("src/layouts/WorkerLayout.tsx");
  assert.match(src, /style=\{\{ paddingTop: "var\(--review-cover, 0px\)" \}\}/);
  assert.match(src, /<header [^>]*sticky top-0[^>]*style=\{\{ top: "var\(--review-cover, 0px\)" \}\}/);
});

test("every screen that pads for the status bar also pads for the strip", () => {
  const files = [...under("src/pages/m"), ...under("src/pages/worker"), "src/components/scan-overlay.tsx"];
  const bare = files.flatMap((f) => read(f).split("\n")
    .flatMap((line, i) => [...line.matchAll(/env\(safe-area-inset-top(?:, ?0px)?\)(?!\s?\+\s?var\(--review-strip, ?0px\))/g)].map(() => `${f}:${i + 1}`)));
  assert.deepEqual(bare, []);
});

test("rows pinned under the phone header include the strip on tablets too", () => {
  assert.match(read("src/pages/m/lib/header-geometry.ts"), /: `calc\(\$\{MOBILE_HEADER_ROW\}px \+ var\(--review-strip, 0px\)\)`;/);
});
