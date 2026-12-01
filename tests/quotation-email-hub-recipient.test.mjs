// ---------------------------------------------------------------------------
// quotation-email-hub-recipient.test.mjs — BUG-2026-11-30-632.
//
// The quotation envelope pre-fills the Email prompt from the customer's
// DEFAULT DELIVERY HUB first, but POST /api/customer-crm/send-quote only
// allowed customers.email + contact emails — so the address the app itself
// suggested came back 403. And hubs are saved with "" for an empty field, so
// `hub.email ?? cust.email` let a blank hub hide the customer's real address.
//
// Behavioural: the real send handler runs on a stub DB with the mail provider
// intercepted at fetch (same seam as customer-crm-quote-recipient.test.mjs).
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}

const PDF = "JVBERi0xLjQKJcOkw7zDtsOfCg==";
const CUSTOMERS = [
  { id: "cust-1", org_id: "hookka", email: "buyer@customer.example" },
  { id: "cust-b", org_id: "tenant-b", email: "x@othertenant.example" },
];
const HUBS = [
  { customerId: "cust-1", email: "Branch@Customer.Example" },
  { customerId: "cust-1", email: "" },
  { customerId: "cust-b", email: "hub@othertenant.example" },
];

function makeDb() {
  function prepare(sql) {
    let bound = [];
    const api = {
      bind(...a) { bound = a; return api; },
      async first() {
        if (/FROM customers WHERE/i.test(sql)) {
          const hit = CUSTOMERS.find((r) => r.id === bound[0] && r.org_id === bound[1]);
          return hit ? { ...hit } : null;
        }
        return null;
      },
      async all() {
        if (/FROM delivery_hubs/i.test(sql)) {
          const [custId, orgId] = bound;
          const cust = CUSTOMERS.find((r) => r.id === custId && r.org_id === orgId);
          return { results: cust ? HUBS.filter((h) => h.customerId === custId).map((h) => ({ email: h.email })) : [] };
        }
        return { results: [] };
      },
      async run() { return { success: true }; },
    };
    return api;
  }
  return { prepare };
}

async function send(body, orgId = "hookka") {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (/api\.resend\.com|api\.brevo\.com/.test(String(url))) {
      sent.push(JSON.parse(init?.body ?? "{}"));
      return new Response(JSON.stringify({ id: "stub" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return realFetch(url, init);
  };
  try {
    const mod = await import(
      pathToFileURL(resolve(process.cwd(), "src/api/routes/customer-crm.ts")).href + `?t=${Math.random()}`
    );
    const parent = new Hono();
    parent.use("*", async (c, next) => {
      c.set("DB", c.env?.DB);
      c.set("orgId", orgId);
      c.set("userRole", "SALES");
      c.set("userId", "u1");
      await next();
    });
    parent.route("/", mod.default);
    const res = await parent.request(
      "/send-quote",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      { DB: makeDb(), RESEND_API_KEY: "stub-key-not-a-real-secret" },
    );
    return { res, json: await res.json().catch(() => ({})), sent };
  } finally {
    globalThis.fetch = realFetch;
  }
}

test("the customer's delivery-hub email is an allowed recipient (was 403)", async () => {
  const { res, sent } = await send({ customerId: "cust-1", to: "branch@customer.example", pdfBase64: PDF });
  assert.equal(res.status, 200);
  assert.equal(sent.length, 1);
});

test("a stranger's address is still refused", async () => {
  const { res, sent } = await send({ customerId: "cust-1", to: "attacker@evil.example", pdfBase64: PDF });
  assert.equal(res.status, 403);
  assert.equal(sent.length, 0);
});

test("another tenant's hub email does not unlock", async () => {
  const { res, sent } = await send({ customerId: "cust-b", to: "hub@othertenant.example", pdfBase64: PDF });
  assert.notEqual(res.status, 200);
  assert.equal(sent.length, 0);
});

test("blank hub fields fall through to the customer's own values", async () => {
  const { firstFilled } = await import(
    pathToFileURL(resolve(process.cwd(), "src/api/routes/customer-quotation.ts")).href
  );
  assert.equal(firstFilled("", "buyer@customer.example"), "buyer@customer.example");
  assert.equal(firstFilled("   ", null), null);
  assert.equal(firstFilled("hub@x.example", "buyer@x.example"), "hub@x.example");
  assert.equal(firstFilled(null, undefined), null);
  const src = readFileSync(new URL("../src/api/routes/customer-quotation.ts", import.meta.url), "utf8");
  assert.match(src, /email: firstFilled\(hub\?\.email, cust\.email\)/);
  assert.match(src, /phone: firstFilled\(hub\?\.phone, cust\.phone\)/);
  assert.match(src, /address: firstFilled\(hub\?\.address, cust\.companyAddress\)/);
});
