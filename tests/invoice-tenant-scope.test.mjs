// Every by-id invoice handler is scoped to the caller's own company (BUG-CLASSES C12).
//
// The list, stats and aging reads bound orgId; the four by-id entry points next to
// them did not (read 2026-12-11): GET /:id, GET /:id/print-extras, PUT /:id,
// DELETE /:id each opened `FROM invoices WHERE id = ?`. One company uses the system
// today, so none was exploitable; with a second, an invoice id was enough to read,
// edit, void or delete another company's invoice.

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

test("no by-id invoice handler is left without a company predicate", () => {
  const re = /^app\.(get|post|put|patch|delete)\("([^"]*:id[^"]*)"/gm;
  const starts = [];
  let m;
  while ((m = re.exec(src))) starts.push({ key: `${m[1]} ${m[2]}`, at: m.index });
  const missing = starts
    .filter((h) => {
      const next = src.indexOf("\napp.", h.at + 1);
      return !/getOrgId\(c\)/.test(src.slice(h.at, next === -1 ? src.length : next));
    })
    .map((h) => h.key);
  assert.ok(starts.length >= 5, `expected the by-id handlers, found ${starts.length}`);
  assert.deepEqual(missing, [], `by-id invoice handlers with no company scoping:\n  ${missing.join("\n  ")}`);
});
