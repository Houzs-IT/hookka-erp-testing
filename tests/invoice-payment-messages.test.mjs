// Invoice / payment buttons say why they failed (BUG-2026-12-25-971).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles it on Node 22+.
}

const load = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { paymentRefusalText, UNCLEAR_SAVE } = await load("src/lib/humanize-error.ts");
const { recordInvoicePayment } = await load("src/pages/m/lib/invoice-payment.ts");
const read = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");

const LOCK = "Cannot edit Invoice INV-1 — a payment has been recorded. Issue a credit note instead.";
const NEXT = "This invoice already has a payment. Record the next one in Payments.";

test("paymentRefusalText replaces only the payment lock", () => {
  assert.equal(paymentRefusalText(LOCK), NEXT);
  assert.equal(paymentRefusalText("Cannot edit a cancelled invoice"), "Cannot edit a cancelled invoice");
});

async function pay(putResponse) {
  const real = globalThis.fetch;
  globalThis.fetch = async (_url, init = {}) =>
    init.method === "PUT"
      ? putResponse()
      : new Response(JSON.stringify({ success: true, data: { status: "SENT", totalSen: 1000, paidAmount: 0 } }), { status: 200 });
  try {
    return await recordInvoicePayment({ id: "i1", opened: { totalSen: 1000, paidSen: 0 }, amountSen: 100, method: "CASH", reference: "r" });
  } finally {
    globalThis.fetch = real;
  }
}

test("phone: a readable lock refusal is shown in plain words, nothing touched", async () => {
  const r = await pay(() => new Response(JSON.stringify({ error: LOCK }), { status: 403 }));
  assert.deepEqual(r, { ok: false, error: NEXT, touched: false });
});

test("phone: an unreadable 502 may already be saved", async () => {
  const r = await pay(() => new Response("<html>bad gateway</html>", { status: 502 }));
  assert.deepEqual(r, { ok: false, error: UNCLEAR_SAVE, touched: true });
});

test("no payment or status button swallows its error", () => {
  const list = read("src/pages/invoices/index.tsx");
  const between = (s, a, b) => s.slice(s.indexOf(a), s.indexOf(b, s.indexOf(a)));
  for (const [a, b] of [
    ["const advanceStatus", "Only DRAFT invoices"],
    ["downloadCombinedUnifiedInvoicePdf } = await", "const recordPayment"],
    ["const recordPayment", "// Filtered invoices"],
  ]) {
    const part = between(list, a, b);
    assert.match(part, /toast\.error\(/, a);
    assert.doesNotMatch(part, /\/\/ ignore|best-effort; the button/, a);
  }
  const create = between(read("src/pages/invoices/payments.tsx"), "const handleCreate", "const cancelEdit");
  assert.doesNotMatch(create, /\/\/ ignore/);
  const failed = create.slice(create.indexOf("} catch (err) {"));
  assert.match(failed, /toast\.error\(/);
  assert.doesNotMatch(failed, /afterWrite|onSaved/);
});
