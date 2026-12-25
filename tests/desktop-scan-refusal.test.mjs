// The office scan page says why a scan was refused (fetchJson throws on 409 / 429).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { z } from "zod";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { fetchJson } = await import("../src/lib/fetch-json.ts");
const { describeScanRefusal, refusedScan } = await import("../src/lib/scan-refusal.ts");

/** What the page ends up with for one server answer (no answer when `body` is null). */
async function scan(status, body) {
  const real = globalThis.fetch;
  globalThis.fetch = async () => {
    if (body === null) throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(body), { status });
  };
  try {
    const data = await fetchJson("/api/production-orders/po-1/scan-complete", z.object({ success: z.boolean() }).passthrough(), {
      method: "POST",
      body: {},
    }).catch(refusedScan);
    return describeScanRefusal(data);
  } finally {
    globalThis.fetch = real;
  }
}

test("earlier step not finished: the release dialog gets the refusal", async () => {
  const error = "Finish Framing first.";
  const r = await scan(409, {
    success: false, code: "UPSTREAM_INCOMPLETE", error, canSelfUnlock: true,
    blockedBy: [{ id: "jc-1", departmentCode: "FRAMING", status: "WAITING" }],
  });
  assert.equal(r.sequence.canSelfUnlock, true);
  assert.equal(r.sequence.blockedBy[0].departmentCode, "FRAMING");
  assert.equal(r.message, error);
});
test("already PIC1", async () => {
  const r = await scan(409, { success: false, code: "ALREADY_PIC1", error: "You are already PIC1 on this piece." });
  assert.equal(r.sequence, null);
  assert.match(r.message, /already PIC1 on this job card/);
});
test("dead stock lock: the server's sentence", async () => {
  const error = "This piece came finished from dead stock, so its steps cannot be changed or scanned.";
  assert.deepEqual(await scan(409, { success: false, code: "DEAD_STOCK", error }), { sequence: null, message: error });
});
test("429: scanned a moment ago", async () => {
  const r = await scan(429, { success: false, code: "DEBOUNCE", error: "Just scanned." });
  assert.match(r.message, /just scanned/);
});
test("no answer at all: the scan may be recorded, and the page says so", async () => {
  const lost = await scan(0, null);
  assert.equal(lost.sequence, null);
  assert.match(lost.message, /may already be saved/i);
  assert.doesNotMatch(lost.message, /^Network error/);
});
test("a fault in the page itself is not dressed up as a refusal", () => {
  assert.throws(() => refusedScan(new TypeError("x is not a function")), /not a function/);
});
test("the office scan page reads the refusal", () => {
  const page = readFileSync(new URL("../src/pages/production/scan.tsx", import.meta.url), "utf8");
  assert.match(page, /\}\)\.catch\(refusedScan\);/);
  assert.match(page, /describeScanRefusal\(data\)/);
});
