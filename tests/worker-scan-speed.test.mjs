// Scanning speed on the worker phone (owner 2026-12-25): the camera stays open
// between scans, the lookup is one request, jsQR stays off phones that do not
// need it, and the worker screens are on the phone after a deploy.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { createScanClock, createTurns } = await import("../src/pages/worker/scan-clock.ts");

const read = (f) => readFileSync(f, "utf8").replace(/\r\n/g, "\n");
const scan = read("src/pages/worker/scan.tsx");
const camera = read("src/lib/scan/use-scan-camera.ts");

test("after a code the camera only leaves the screen; X, leaving, another app or a minute give it back", () => {
  const pause = camera.slice(camera.indexOf("const pause = "), camera.indexOf("  useEffect(() => {\n    const v = video.current;"));
  assert.doesNotMatch(pause, /release\(\);|closeCamera\(/, "the next sticker would wait for the camera again");
  assert.match(pause, /window\.setTimeout\(release, REST_MS\)/);
  const stop = camera.slice(camera.indexOf("const stop = "), camera.indexOf("const pause = "));
  assert.match(stop, /release\(\);/);
  assert.match(camera, /if \(document\.hidden\) \{\s*turn\.current\+\+;\s*release\(\);/);
});

test("a sticker that waited for the internet and is scanned again leaves the waiting list", () => {
  assert.match(scan, /clock\.hit\(\);\s*batch\.forgetSticker\(raw\);[^\n]*\s*void handleDecoded\(raw\);\s*return "done";/);
});

test("several photos: a rack or a box among them does not stop the ones behind it", () => {
  const photo = scan.slice(scan.indexOf("const decodeFromFile = "), scan.indexOf("const handleFileChange = "));
  assert.match(photo, /if \(!taken\) await handleDecoded\(raw\);\s*return taken;/);
  assert.match(photo, /for \(let \[next, \.\.\.rest\] = photos; ; \[next, \.\.\.rest\] = rest\) \{/);
  assert.match(photo, /if \(!taken \|\| \(rest\.length > 0 && taken !== "more" && taken !== "again"\)\) return;/);
  assert.match(scan, /return stock\.list\.state\(\)\.rack && isForRack\(raw\)/, "the rack opened by the photo before");
  assert.match(scan, /<StockInPanel [^>]*onScan=\{queue\.length > 0 \? skip : scanNow\} \/>/, "after the question about the next rack");
});

test("the lookup brings the current department with it", () => {
  assert.match(read("src/api/routes/worker.ts"), /const day = await phoneDay\(c, auth\.worker\)\.catch\([\s\S]{0,120}\}\);\n  return c\.json\(\{ success: true, data, \.\.\.day \}\);/);
  assert.match(scan, /if \(day\.currentDept !== undefined\) phoneDayRef\.current = day;/);
});

test("the big readers are loaded only on phones that need them", () => {
  const reader = read("src/lib/scan/camera-reader.ts");
  assert.doesNotMatch(reader, /^import (?!type).* from "(jsqr|@zxing\/library)";/m);
  assert.match(reader, /if \(!got\) void loadReadQr\(\);/);
});

test("the worker screens are cached after a deploy and warmed at the start", () => {
  assert.match(read("vite.config.ts"), /fileName: 'worker-assets\.json'/);
  assert.match(read("public/sw.js"), /'\/worker-assets\.json'/);
  assert.match(read("src/router.tsx"), /m\.prefetchWorkerShell\(\)/);
});

test("each real scan is timed", () => {
  for (const m of ["scan_cam_ms", "scan_decode_ms", "scan_next_ms", "scan_gave_up_ms"]) assert.ok(camera.includes(`"${m}"`), m);
  const told = [];
  let now = 1000;
  const clock = createScanClock((name, ms) => told.push([name, ms]), () => now);
  const after = (ms, what) => { now += ms; clock[what](); };
  clock.card(); // typed: nothing was read by the camera
  clock.hit();
  after(400, "card");
  after(5000, "tap"); // the worker reads the card: not the system's time
  after(700, "answered");
  after(20, "done");
  after(100, "done");
  assert.deepEqual(told, [["scan_lookup_ms", 400], ["scan_post_ms", 700], ["scan_total_ms", 1120]]);
});

test("a look-up that was cancelled, or overtaken by another one, is dropped", () => {
  const turns = createTurns();
  const first = turns.start();
  assert.equal(first(), true);
  const second = turns.start();
  assert.deepEqual([first(), second()], [false, true]);
  turns.drop();
  assert.equal(second(), false);
});
