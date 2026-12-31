// The benign-camera-error filter at the fe-rum ingestion sink
// (src/api/routes/fe-rum.ts).
//
// The point of the filter is to keep the error feed honest: absorb the
// documented best-effort camera noise from stale scanner clients WITHOUT
// swallowing a real scanner regression. So the test pins both directions —
// what must be dropped, and what must always get through.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

const SRC = readFileSync("src/api/routes/fe-rum.ts", "utf8");

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // The test runner already loads tsx.
}
const { isBenignFeError } = await import("../src/api/routes/fe-rum.ts");
const isBenign = (msg, stack = "") => isBenignFeError(msg, stack);

test("the three documented camera messages are dropped", () => {
  assert.ok(isBenign("The associated Track is in an invalid state"));
  assert.ok(isBenign("Unsupported focusMode."));
  assert.ok(isBenign("setPhotoOptions failed"));
});

test("a script that a phone's own in-app browser adds to the page is dropped", () => {
  assert.ok(isBenign("Uncaught ReferenceError: WebViewJavascriptBridge is not defined"));
});

test("the browser's resize note is dropped", () => {
  assert.ok(isBenign("ResizeObserver loop completed with undelivered notifications."));
  assert.ok(isBenign("ResizeObserver loop limit exceeded"));
});

test("an outside message with one of our files in its stack is still counted", () => {
  const ours = "ReferenceError: x | at f (https://erp.example.test/assets/index-abc123.js:1:2)";
  assert.ok(!isBenign("WebViewJavascriptBridge is not defined", ours));
  assert.ok(!isBenign("ResizeObserver loop limit exceeded", ours));
  assert.ok(isBenign("WebViewJavascriptBridge is not defined", "ReferenceError: x | at <anonymous>:1:1"));
});

test("matching is case-insensitive and substring — real payloads vary in casing/suffix", () => {
  assert.ok(isBenign("NotSupportedError: Unsupported focusMode."));
  assert.ok(isBenign("the associated track is in an invalid state (applyConstraints)"));
});

test("a genuine scanner error is NEVER dropped", () => {
  // These are the errors that would signal an actual regression — they must
  // reach the feed.
  assert.ok(!isBenign("Cannot read properties of undefined (reading 'getVideoTracks')"));
  assert.ok(!isBenign("NotAllowedError: Permission denied"));
  assert.ok(!isBenign("getUserMedia is not a function"));
  assert.ok(!isBenign("QR decode worker crashed"));
  assert.ok(!isBenign(""));
});

test("the filter is applied before the write, and only to errors", () => {
  // Guard the wiring: the continue must sit inside the error branch, above the
  // writeDataPoint, so perf/api events are untouched.
  const errBranch = SRC.slice(
    SRC.indexOf('if (ev.kind === "error")'),
    SRC.indexOf('} else if (ev.kind === "perf")'),
  );
  assert.match(errBranch, /if \(isBenignFeError\(.*\)\) continue;/);
  assert.ok(
    errBranch.indexOf("isBenignFeError") < errBranch.indexOf("writeDataPoint"),
    "the drop check must run before the AE write",
  );
});
