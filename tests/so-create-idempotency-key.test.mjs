// Create Sales Order must hold ONE Idempotency-Key across a lost response, for
// both the create POST and the chained /confirm. It used to mint a new UUID on
// every Save click, so Save-again after a dropped response made a second SO.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { useIdempotencyKey } from "../src/lib/idempotency-key.ts";

function mountHook() {
  let api;
  renderToString(createElement(() => { api = useIdempotencyKey(); return null; }));
  return api;
}

// The create page's flow in miniature: POST, then /confirm with `${key}-confirm`.
function saveOrder(withKey, net, sent) {
  return withKey(async (key) => {
    sent.push(key);
    const res = await net.create();
    if (!res.ok) return res;
    sent.push(`${key}-confirm`);
    return net.confirm();
  });
}

const ok = () => new Response("{}", { status: 201 });
const lost = () => Promise.reject(new TypeError("Failed to fetch"));

test("Save again after a lost create response reuses the same key", async () => {
  const { withKey } = mountHook();
  const sent = [];
  await assert.rejects(saveOrder(withKey, { create: lost, confirm: ok }, sent));
  await saveOrder(withKey, { create: ok, confirm: ok }, sent);
  assert.equal(sent[0], sent[1]);
  assert.equal(sent[2], `${sent[0]}-confirm`);
});

test("create committed but /confirm response lost: the retry replays both under the same key", async () => {
  const { withKey } = mountHook();
  const sent = [];
  await assert.rejects(saveOrder(withKey, { create: ok, confirm: lost }, sent));
  await saveOrder(withKey, { create: ok, confirm: ok }, sent);
  assert.deepEqual(sent.slice(2), sent.slice(0, 2));
});

test("a 5xx keeps the key; an answered save drops it so the next order gets a new key", async () => {
  const { withKey } = mountHook();
  const sent = [];
  await saveOrder(withKey, { create: () => new Response("{}", { status: 502 }), confirm: ok }, sent);
  await saveOrder(withKey, { create: ok, confirm: ok }, sent);
  await saveOrder(withKey, { create: ok, confirm: ok }, sent);
  assert.equal(sent[0], sent[1]);
  assert.notEqual(sent[3], sent[1]);
});

test("source: sales/create.tsx sends the held key on create and confirm, no per-click UUID", () => {
  const src = readFileSync("src/pages/sales/create.tsx", "utf8");
  assert.match(src, /const soIdem = useIdempotencyKey\(\);/);
  assert.match(src, /await soIdem\.withKey\(async \(idemKey\) => \{/);
  assert.match(src, /"Idempotency-Key": idemKey,/);
  assert.match(src, /"Idempotency-Key": `\$\{idemKey\}-confirm`,/);
  assert.doesNotMatch(src, /const idemKey = crypto\.randomUUID\(\)/);
});

// Same class (BUG-2026-11-30-683): every create that sent a per-click UUID now sends the held key.
for (const [page, held] of [
  ["src/pages/consignment/create.tsx", /await coIdem\.withKey\(async \(idemKey\) => \{/],
  ["src/pages/invoices/index.tsx", /invoiceIdem\.withKey\(\(key\) => fetchJson\("\/api\/invoices"/],
  ["src/pages/sales/index.tsx", /transferInvIdem\.withKey\(matchedDO\.id, \(key\) =>\s*fetchJson\("\/api\/invoices"/],
  ["src/pages/invoices/payments.tsx", /receiptIdem\.withKey\(\(key\) => fetchJson\("\/api\/payments"/],
  ["src/pages/invoices/supplier-payments.tsx", /payIdem\.withKey\("tf", [\s\S]*payIdem\.withKey\(editingNo \? "restate" : "pay", /],
  ["src/pages/accounting/index.tsx", /opIdem\.withKey\(editingNo \? "restate" : "create", \(key\) => fetch\(url,/],
  ["src/pages/m/screens/orders/SvOrderForm.tsx", /svIdem\.withKey\(\(key\) => mutateJson/],
  ["src/pages/m/config/forms.ts", /idemKey \|\|= uuid\(\);[\s\S]*"Idempotency-Key": idemKey,\s*\}\);\s*if \(resultAnswered\(res\)\) idemKey = "";/],
]) {
  test(`source: ${page} holds its create key across a lost response`, () => {
    assert.match(readFileSync(page, "utf8"), held);
  });
}
