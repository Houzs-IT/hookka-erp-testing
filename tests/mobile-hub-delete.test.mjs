// mobile-hub-delete.test.mjs — BUG-2026-12-25-997.
// The server deletes only the hubs named in `deletedHubIds`; the phone's deleteHub
// just left the hub out of the list, so the hub would have stayed.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { deleteHub } = await import("../src/pages/m/config/forms.ts");

test("deleteHub names the deleted hub and passes a refusal on", async () => {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (init.method === "PUT") sent.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ success: false, error: "refused" }), { status: 409 });
  };
  try {
    const res = await deleteHub({ deliveryHubs: [{ id: "h1" }, { id: "h2" }] }, "c1", "h1");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, "/api/customers/c1");
    assert.deepEqual(sent[0].body.deletedHubIds, ["h1"]);
    assert.deepEqual(sent[0].body.deliveryHubs, [{ id: "h2" }]);
    assert.deepEqual(res, { ok: false, error: "refused" });
  } finally {
    globalThis.fetch = realFetch;
  }
});
