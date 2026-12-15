// ---------------------------------------------------------------------------
// security-hk06-print-escape.test.mjs — HK-06 (security audit 2026-12-15).
//
// The print windows (window.open("") + document.write, same origin) wrote
// user-entered names and refs into HTML unescaped, so markup stored in a
// customer / supplier / product name ran in the print window. Every value is
// now escaped with the shared src/lib/html-escape.ts.
//
// The markup used below is harmless (<b>, <i>); the test only checks that it
// comes out as text, not as tags.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles the .ts import without a loader.
}

const MARKUP = `ZZTEST <b>Bold</b> "quoted" & 'single'`;
const ESCAPED = "ZZTEST &lt;b&gt;Bold&lt;/b&gt; &quot;quoted&quot; &amp; &#39;single&#39;";
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("HK-06: escapeHtml escapes the five HTML specials and blanks null", async () => {
  const { escapeHtml } = await import("../src/lib/html-escape.ts");
  assert.equal(escapeHtml(MARKUP), ESCAPED);
  assert.equal(escapeHtml(null), "");
  assert.equal(escapeHtml(undefined), "");
  assert.equal(escapeHtml(12), "12");
});

test("HK-06: the customer statement print escapes the name, code and refs", async () => {
  const { buildCustomerStatementHtml } = await import("../src/lib/print-party-statement.ts");
  const html = buildCustomerStatementHtml({
    companyName: "ZZTEST Co",
    customer: { name: MARKUP, code: "<i>C1</i>" },
    from: "2026-12-01",
    to: null,
    openingSen: 0,
    closingSen: 1000,
    rows: [{ date: "2026-12-02", ref: "<i>INV</i>", type: "INVOICE", debitSen: 1000, creditSen: 0, runningSen: 1000 }],
  });
  assert.ok(!html.includes("<b>Bold</b>"), "name markup must not survive as tags");
  assert.ok(!html.includes("<i>"), "code / ref markup must not survive as tags");
  assert.ok(html.includes(`<title>Statement — ${ESCAPED}</title>`));
  assert.ok(html.includes("&lt;i&gt;INV&lt;/i&gt;"));
  assert.ok(html.includes("2026-12-01 → …"), "the date range still prints");
});

test("HK-06: the debtor / creditor ledger print escapes party names and refs", async () => {
  const { buildPartyLedgerHtml } = await import("../src/lib/print-party-statement.ts");
  const html = buildPartyLedgerHtml({
    companyName: "ZZTEST Co",
    title: "Creditor Ledger",
    parties: [
      {
        party: { name: MARKUP, code: "<i>S1</i>" },
        openingSen: 0,
        closingSen: 500,
        rows: [{ date: "2026-12-02", ref: "<i>PI</i>", type: "PURCHASE_INVOICE", debitSen: 0, creditSen: 500, runningSen: 500 }],
      },
    ],
  });
  assert.ok(!html.includes("<b>Bold</b>"));
  assert.ok(!html.includes("<i>S1") && !html.includes("<i>PI"), "code / ref markup must not survive as tags");
  assert.ok(html.includes(ESCAPED));
  assert.ok(html.includes("purchase invoice"), "type still prettified");
  assert.match(html, /TOTAL CR RM\s?5\.00/);
});

test("HK-06: the accounting page prints through the escaping builders", () => {
  const src = read("src/pages/accounting/index.tsx");
  assert.doesNotMatch(src, /\$\{stmt\.customer\.name\}/, "statement name no longer written raw");
  assert.doesNotMatch(src, /\$\{pl\.party\.name\}/, "ledger party name no longer written raw");
  assert.match(src, /buildCustomerStatementHtml\(/);
  assert.match(src, /buildPartyLedgerHtml\(/);
  // The two local escapers that left quotes alone now use the shared one.
  assert.doesNotMatch(src, /const esc = \(s: string\) => s\.replace\(\/&\/g, "&amp;"\)\.replace\(\/<\/g, "&lt;"\);/);
});

test("HK-06: the other print windows escape their user-entered fields", () => {
  const bom = read("src/pages/bom.tsx");
  assert.match(bom, /\$\{escapeHtml\(product\.code\)\} — \$\{escapeHtml\(product\.name\)\}/);
  assert.match(bom, /\$\{escapeHtml\(wipCodeText\)\}/);
  assert.doesNotMatch(bom, /<span class="mat">\$\{label\}/);
  const doQr = read("src/components/delivery/do-qr-dialog.tsx");
  assert.match(doQr, /<div class="doc-no">\$\{escapeHtml\(docNo\)\}<\/div>/);
  const dept = read("src/lib/dept-qr-poster.ts");
  assert.match(dept, /<div class="dept">\$\{escapeHtml\(cd\.label\)\}<\/div>/);
  const sales = read("src/pages/sales/detail.tsx");
  assert.match(sales, /Original PO — \$\{escapeHtml\(order\.customerPOId \|\| order\.companySOId\)\}/);
  const prod = read("src/pages/production/index.tsx");
  assert.equal((prod.match(/filterBits\.map\(\(b\) => escapeHtmlShared\(b\)\)/g) ?? []).length, 2);
  const wh = read("src/pages/warehouse.tsx");
  assert.equal((wh.match(/const esc = escapeHtml;/g) ?? []).length, 3);
});

test("HK-06 (review M1): the production-schedule overview rows escape every SO / customer field", () => {
  const prod = read("src/pages/production/index.tsx");
  const start = prod.indexOf("const rowsHtml = visibleOrders.map((o) => {");
  const end = prod.indexOf("columnCount = 7", start);
  assert.ok(start > 0 && end > start, "overview row builder found");
  const rows = prod.slice(start, end);
  for (const f of ["poNo", "productCode", "customerName", "customerPOId", "quantity"]) {
    assert.match(rows, new RegExp(`escapeHtmlShared\\(o\\.${f} \\|\\| ""\\)`), `${f} escaped`);
    assert.doesNotMatch(rows, new RegExp(`>\\$\\{o\\.${f} \\|\\| ""\\}<`), `${f} never raw`);
  }
  assert.match(rows, /details\.map\(\(x\) => escapeHtmlShared\(x\)\)/, "fabric / size details escaped");
  // No other raw `${o.<field>}` inside an element in the row template.
  const tpl = rows.slice(rows.indexOf("return `<tr>"));
  assert.doesNotMatch(tpl, />\$\{o\.[A-Za-z]+/, "no raw order field written into a cell");
});
