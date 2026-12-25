// The time limit used to end when the headers arrived: a line that died after
// them left the save button spinning for ever.
import { test, mock } from "node:test";
import assert from "node:assert/strict";

let signal;
let reply;
globalThis.window = {
  location: { origin: "https://erp.example", href: "https://erp.example/", pathname: "/", search: "" },
  fetch: async (_input, init) => {
    signal = init?.signal;
    return reply(init?.signal);
  },
  addEventListener() {},
  dispatchEvent() {},
};
globalThis.document ??= { cookie: "" };
mock.timers.enable({ apis: ["setTimeout"] });
await import("../src/lib/api-client.ts");

const stalled = (s) =>
  new Response(
    new ReadableStream({
      start(c) {
        s.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
      },
    }),
    { headers: { "content-type": "application/json" } },
  );
const settle = () => new Promise((r) => setImmediate(r));

test("a save whose answer stops half way fails after 30 s", async () => {
  reply = stalled;
  const res = await window.fetch("/api/sales-orders", { method: "POST" });
  const body = assert.rejects(res.json());
  mock.timers.tick(31_000);
  assert.equal(signal.aborted, true);
  await body;
});

test("an answer that was read, a read and a path without a limit are left alone", async () => {
  reply = () => Response.json({ success: true });
  const res = await window.fetch("/api/sales-orders", { method: "PUT" });
  assert.deepEqual(await res.json(), { success: true });
  await settle();
  mock.timers.tick(31_000);
  assert.equal(signal.aborted, false);

  reply = stalled;
  await window.fetch("/api/sales-orders");
  mock.timers.tick(31_000);
  assert.equal(signal.aborted, false, "GET");
  await window.fetch("/api/scan-po/extract", { method: "POST" });
  mock.timers.tick(31_000);
  assert.equal(signal.aborted, false, "no-limit path");
});
