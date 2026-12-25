// api-client-ocr-no-timeout.test.mjs — BUG-2026-10-19-334.
// The global fetch patch aborted every /api/* call at 30s, including the
// scan-queue /work request, so a PO whose Claude call took 31s was cancelled
// every attempt. OCR paths are exempt; everything else keeps the cap.
import { test, mock } from "node:test";
import assert from "node:assert/strict";

const signals = [];
globalThis.window = {
  location: { origin: "https://erp.example", href: "https://erp.example/" },
  fetch: (_input, init) => {
    signals.push(init?.signal);
    return new Promise(() => {});
  },
  addEventListener() {},
};
globalThis.document ??= { cookie: "" };
mock.timers.enable({ apis: ["setTimeout"] });
const { NO_TIMEOUT_PATH } = await import("../src/lib/api-client.ts");

function abortedAfter31s(url) {
  signals.length = 0;
  void window.fetch(url, { method: "POST" });
  mock.timers.tick(31_000);
  return signals[0].aborted;
}

test("OCR requests are not cut at 30s", () => {
  assert.equal(abortedAfter31s("/api/scan-queue/batch/sqb-1/work"), false);
  assert.equal(abortedAfter31s("/api/scan-po/extract"), false);
  assert.equal(abortedAfter31s("/api/scan-supplier/extract"), false);
});

test("every other /api call keeps the 30s cap", () => {
  assert.equal(abortedAfter31s("/api/scan-queue/batch/sqb-1"), true);
  assert.equal(abortedAfter31s("/api/sales-orders"), true);
  assert.ok(!NO_TIMEOUT_PATH.test("/api/scan-queue/batch/sqb-1/work/x"));
});

function abortedAfter(ms, url, init) {
  signals.length = 0;
  void window.fetch(url, { method: "POST", ...init });
  mock.timers.tick(ms);
  return signals[0].aborted;
}

test("a file upload has 180 s, a photo inside JSON and the clock have 60 s", () => {
  const file = new FormData();
  assert.equal(abortedAfter(170_000, "/api/files", { body: file }), false);
  assert.equal(abortedAfter(181_000, "/api/files", { body: file }), true);
  const photo = JSON.stringify({ photoDataUrl: "data:image/jpeg;base64,AAAA" });
  for (const [url, body] of [["/api/worker/clock", "{}"], ["/api/worker/issues", photo]]) {
    assert.equal(abortedAfter(55_000, url, { body }), false, url);
    assert.equal(abortedAfter(61_000, url, { body }), true, url);
  }
});

test("the caller's own shorter limit still wins", () => {
  const ctrl = new AbortController();
  signals.length = 0;
  void window.fetch("/api/files", { method: "POST", body: new FormData(), signal: ctrl.signal });
  ctrl.abort();
  assert.equal(signals[0].aborted, true);
});
