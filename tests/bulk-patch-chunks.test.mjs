// A batch action on the Production page used to send every ticked row in one
// request, and the server refuses more than 50. bulkPatch() sends any number of
// rows 50 at a time, and says which ones did not save.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { bulkPatch, BULK_PATCH_MAX } from "../src/lib/bulk-patch.ts";

const rows = (n) => Array.from({ length: n }, (_, i) => ({ poId: `po${i}`, jobCardId: `jc${i}` }));

/** Stand-in server. `reply(call, patches)` overrides the all-saved answer. */
function server(reply) {
  const sizes = [];
  globalThis.fetch = async (_url, init) => {
    const { patches } = JSON.parse(init.body);
    sizes.push(patches.length);
    const r = reply?.(sizes.length, patches);
    if (r instanceof Error) throw r;
    if (r) return new Response(JSON.stringify(r.body), { status: r.status });
    return Response.json({ results: patches.map((p) => ({ jobCardId: p.jobCardId, success: true })) });
  };
  return sizes;
}

function toasts() {
  const info = [];
  const error = [];
  return { info: (m) => info.push(m), error: (m) => error.push(m), seen: { info, error } };
}

test("386 rows go 50 at a time, every row answered in order", async () => {
  const sizes = server();
  const t = toasts();
  const { res, j } = await bulkPatch(rows(386), t);
  assert.equal(res.ok, true);
  assert.deepEqual(sizes, [50, 50, 50, 50, 50, 50, 50, 36]);
  assert.deepEqual(j.results.map((r) => r.jobCardId), rows(386).map((r) => r.jobCardId));
  assert.ok(j.results.every((r) => r.success));
  assert.equal(t.seen.error.length, 0);
  assert.ok(t.seen.info.length > 0, "a long save says it is still running");
});

test("50 rows or fewer is one quiet request", async () => {
  const sizes = server();
  const t = toasts();
  await bulkPatch(rows(BULK_PATCH_MAX), t);
  assert.deepEqual(sizes, [50]);
  assert.equal(t.seen.info.length, 0);
});

test("a rejected first batch is passed through: nothing saved, nothing else sent", async () => {
  const sizes = server(() => ({ status: 403, body: { error: "no", missingPermission: "x" } }));
  const { res, j } = await bulkPatch(rows(120), toasts());
  assert.equal(res.ok, false);
  assert.equal(res.status, 403);
  assert.equal(j.missingPermission, "x");
  assert.deepEqual(sizes, [50]);
});

for (const [name, failure] of [
  ["a 500", { status: 500, body: { error: "boom" } }],
  ["a dropped connection", new Error("aborted")],
]) {
  test(`${name} on batch 2 stops the run and counts what is unsaved`, async () => {
    const sizes = server((call) => (call === 2 ? failure : undefined));
    const t = toasts();
    const { res, j } = await bulkPatch(rows(130), t);
    assert.equal(res.ok, true, "batch 1 did save, so this is not 'nothing was saved'");
    assert.deepEqual(sizes, [50, 50], "batch 3 is never sent");
    assert.equal(j.results.length, 130);
    assert.equal(j.results.filter((r) => r.success).length, 50);
    assert.match(j.results[50].error, /may or may not/);
    assert.match(j.results[100].error, /not sent/);
    assert.match(t.seen.error[0], /50 saved.*50 may or may not.*30 (were )?not sent/);
  });
}

test("one batch that drops keeps the old behaviour: the caller's catch runs", async () => {
  server(() => new Error("aborted"));
  await assert.rejects(bulkPatch(rows(10), toasts()), /aborted/);
});

// The three dialogs, and the two due-date bars, must all go through the helper.
test("Production batch actions use bulkPatch", () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
  const page = read("../src/pages/production/index.tsx");
  assert.equal(page.match(/await bulkPatch\(patches, toast\)/g)?.length, 4);
  assert.match(read("../src/pages/planning/index.tsx"), /await bulkPatch\(patches, toast\)/);
  assert.match(read("../src/api/routes/production-orders.ts"), /patches\.length > BULK_PATCH_MAX/);
});
