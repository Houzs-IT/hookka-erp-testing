// Scanning speed on the worker phone (owner 2026-12-25): the camera stays open
// between scans, the lookup is one request, jsQR stays off phones that do not
// need it, and the worker screens are on the phone after a deploy.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const read = (f) => readFileSync(f, "utf8").replace(/\r\n/g, "\n");
const scan = read("src/pages/worker/scan.tsx");

test("a hit pauses the camera; only X, leaving and background stop it", () => {
  const onHit = scan.slice(scan.indexOf("const onHit = "), scan.indexOf("const considerHit = "));
  assert.doesNotMatch(onHit, /stopLiveScan|setTimeout/);
  const pause = scan.slice(scan.indexOf("const pauseLiveScan = "), scan.indexOf("const deliverHit = "));
  assert.doesNotMatch(pause, /getTracks\(\)/);
  assert.match(scan, /if \(document\.hidden\) stopLiveScan\(\);/);
});

test("the lookup brings the current department with it", () => {
  assert.match(read("src/api/routes/worker.ts"), /const day = await phoneDay\(c, auth\.worker\)\.catch\([\s\S]{0,120}\}\);\n  return c\.json\(\{ success: true, data, \.\.\.day \}\);/);
  assert.match(scan, /if \(day\.currentDept !== undefined\) phoneDayRef\.current = day;/);
});

test("jsQR is loaded only when it is needed", () => {
  assert.doesNotMatch(scan, /^import .* from "jsqr";/m);
  assert.match(scan, /if \(!nativeDetector\) void loadJsQR\(\);/);
});

test("the worker screens are cached after a deploy and warmed at the start", () => {
  assert.match(read("vite.config.ts"), /fileName: 'worker-assets\.json'/);
  assert.match(read("public/sw.js"), /'\/worker-assets\.json'/);
  assert.match(read("src/router.tsx"), /m\.prefetchWorkerShell\(\)/);
});

test("each real scan is timed", () => {
  for (const m of ["scan_cam_ms", "scan_decode_ms", "scan_lookup_ms", "scan_post_ms", "scan_total_ms"]) {
    assert.ok(scan.includes(`reportPerf("${m}"`), m);
  }
});
