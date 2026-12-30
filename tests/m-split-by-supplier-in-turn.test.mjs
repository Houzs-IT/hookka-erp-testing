// The phone's "Split by supplier" sends one purchase order per supplier: the next one starts
// when the last one is answered, with no fixed wait between them (BUG-2026-12-29-180422).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./_alias-loader.mjs", import.meta.url);
const { postPoGroups } = await import("../src/pages/m/screens/procurement/actions.ts");

test("one order at a time, in supplier order, with no wait between them", async (t) => {
  const real = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout };
  t.after(() => Object.assign(globalThis, real));
  const log = [], waits = [];
  globalThis.fetch = async (_url, init) => {
    const { supplierName } = JSON.parse(init.body);
    log.push(`sent ${supplierName}`);
    await new Promise((done) => setImmediate(done));
    log.push(`answered ${supplierName}`);
    return supplierName === "B"
      ? new Response(JSON.stringify({ success: false, error: "No price" }), { status: 400 })
      : new Response(JSON.stringify({ success: true, data: {} }), { status: 201 });
  };
  globalThis.setTimeout = (fn, ms, ...rest) => { waits.push(ms); return real.setTimeout(fn, 0, ...rest); };

  const result = await postPoGroups(["A", "B", "C"].map((supplierName) => ({ supplierName })));

  assert.deepEqual(log, ["sent A", "answered A", "sent B", "answered B", "sent C", "answered C"]);
  assert.deepEqual(waits, []);
  assert.equal(result.ok, 2);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0], /^B: /);
});
