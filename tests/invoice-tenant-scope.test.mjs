// Every by-id invoice handler is scoped to the caller's company: BUG-2026-12-11-828 (BUG-CLASSES C12).

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
try { register("tsx/esm", pathToFileURL("./")); } catch { /* native strip */ }

const { computeInvoicePrintExtras } = await import(
  pathToFileURL(resolve(process.cwd(), "src/api/lib/invoice-print-extras.ts")).href
);

// The invoice header read honours its binds positionally: id, then orgId when bound.
function stubDb(invoices) {
  return {
    prepare(sql) {
      return {
        bind(...args) {
          const rows = sql.includes("FROM invoices ")
            ? invoices.filter((r) => r.id === args[0] && (args.length < 2 || r.orgId === args[1]))
            : [];
          return {
            async all() { return { results: rows }; },
            async first() { return rows[0] ?? null; },
            async run() { return {}; },
          };
        },
      };
    },
  };
}

const book = [{ id: "INV-B", orgId: "org-b", salesOrderId: null, deliveryOrderId: null, paidAmount: 0 }];

test("another company's invoice id prints nothing (the route answers 404)", async () => {
  assert.equal(await computeInvoicePrintExtras(stubDb(book), "INV-B", "org-a"), null);
});

test("the owning company still gets its print extras", async () => {
  const out = await computeInvoicePrintExtras(stubDb(book), "INV-B", "org-b");
  assert.notEqual(out, null);
});

const src = readFileSync(new URL("../src/api/routes/invoices.ts", import.meta.url), "utf8");

test("every by-id invoice handler reads the invoice with a company predicate", () => {
  // The SQL itself, not a getOrgId call somewhere in the handler: a later call
  // (e.g. the re-read after PUT) would hide a first read that lost its predicate.
  const SCOPED = /FROM invoices WHERE id = \? AND orgId = \?/;
  const fetchFn = src.slice(src.indexOf("async function fetchInvoiceWithChildren"), src.indexOf("\n}\n", src.indexOf("async function fetchInvoiceWithChildren")));
  assert.match(fetchFn, SCOPED, "fetchInvoiceWithChildren (GET /:id) reads unscoped");
  assert.match(fetchFn, /orgId: string/);
  const re = /^app\.(get|post|put|patch|delete)\("([^"]*:id[^"]*)"/gm;
  const missing = [];
  let m, n = 0;
  while ((m = re.exec(src))) {
    n++;
    const next = src.indexOf("\napp.", m.index + 1);
    const body = src.slice(m.index, next === -1 ? src.length : next);
    const first = body.match(/FROM invoices WHERE id = \?[^"`]*/);
    const scoped = first
      ? SCOPED.test(first[0])
      : /fetchInvoiceWithChildren\(c\.var\.DB, id, getOrgId\(c\)\)|computeInvoicePrintExtras\(c\.var\.DB, id, getOrgId\(c\)\)/.test(body);
    if (!scoped) missing.push(`${m[1]} ${m[2]}`);
  }
  assert.ok(n >= 5, `expected the by-id handlers, found ${n}`);
  assert.deepEqual(missing, [], `by-id invoice handlers whose first invoice read is unscoped:\n  ${missing.join("\n  ")}`);
});

test("a new invoice is stamped with the creator's company, so its own re-read finds it", () => {
  const post = src.slice(src.indexOf('app.post("/",'), src.indexOf("\napp.", src.indexOf('app.post("/",') + 1));
  assert.match(post, /INSERT INTO invoices \([^)]*\borgId\b/);
});
