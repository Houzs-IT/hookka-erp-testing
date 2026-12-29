// Phone walk round 1 (25 Dec): /m has a message box, long lists paint 40 rows, long selects
// are searchable. Server-rendered with fixtures: markup and wiring, not a real phone.
import test from "node:test";
import assert from "node:assert/strict";
import React, { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve as resolvePath } from "node:path";
import { renderScreen, listFixture } from "./_ssr-sales.mjs";

// The approvals hook fetches in an effect, which a server render never runs: serve its rows from a global.
const HOOK = "data:text/javascript," + encodeURIComponent("export function useAiApprovals(){const rows=globalThis.__APPROVALS__;return{rows,waiting:rows,ownWaiting:rows,busy:null,working:'',decide(){},decideAll(){},resume(){},retry(){}}}");
register("data:text/javascript," + encodeURIComponent(`export function resolve(s,c,n){return s==="@/pages/settings/useAiApprovals"?{url:${JSON.stringify(HOOK)},shortCircuit:true}:n(s,c)}`));

const load = (p) => import(pathToFileURL(resolvePath(process.cwd(), p)).href);
const read = (p) => readFileSync(new URL(`../src/pages/m/${p}`, import.meta.url), "utf8");
const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

const approval = { id: "a1", state: "waiting", tier: "normal", module: "sales", title: "Change one delivery date", lines: [], notes: [], calls: [], waitingSince: "2026-12-25T00:00:00Z", expiresAt: "2026-12-30T00:00:00Z", result: "", pairs: [] };

for (const [name, rows, want] of [["no rows", [], "All done."], ["one row", [approval], "Change one delivery date"]]) {
  test(`/m/ai-approvals opens with ${name}, inside the phone message box`, async () => {
    globalThis.__APPROVALS__ = rows;
    globalThis.sessionStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
    globalThis.localStorage ??= globalThis.sessionStorage;
    const html = await renderScreen("src/pages/m/screens/AiApprovalsScreen.tsx", "AiApprovalsScreen", { route: "/m/ai-approvals", routePath: "/m/ai-approvals" })
      .catch((e) => e);
    // Without a provider the screen throws: that was the crash.
    assert.match(String(html), /useToast must be used inside/);
    const { ToastProvider } = await load("src/components/ui/toast.tsx");
    const { AiApprovalsScreen } = await load("src/pages/m/screens/AiApprovalsScreen.tsx");
    const { MemoryRouter } = await import("react-router-dom");
    const { ResponsiveLayoutProvider, resolveResponsiveLayout } = await load("src/pages/m/lib/responsive-layout.tsx");
    const ok = renderToStaticMarkup(
      h(ResponsiveLayoutProvider, { value: resolveResponsiveLayout(390) },
        h(MemoryRouter, null, h(ToastProvider, { place: "phone" }, h(AiApprovalsScreen)))),
    );
    assert.ok(text(ok).includes(want), want);
    assert.match(ok, /aria-label="Notifications"[^>]*left:16px;right:16px;bottom:calc\(var\(--m-tabbar-top\)/);
  });
}

test("the /m shell wraps every route in the phone message box, which hears the api-client warnings", () => {
  const shell = read("MobileLayout.tsx");
  const open = shell.indexOf('<ToastProvider place="phone">');
  assert.ok(open > 0 && open < shell.indexOf("ref={shellRef}") && shell.indexOf("</ToastProvider>") > shell.indexOf("</RouteGuard>"), "around the whole frame");
  const toast = readFileSync(new URL("../src/components/ui/toast.tsx", import.meta.url), "utf8");
  const sheetZ = Number(read("components/Sheet.tsx").match(/zIndex: (\d+)/)[1]);
  assert.ok(Number(toast.match(/fixed z-\[(\d+)\]/)[1]) > sheetZ, "a message stands over an open sheet");
  for (const ev of ["hookka:movement-error", "hookka:list-truncated"]) assert.ok(toast.includes(`addEventListener("${ev}"`), ev);
});

// The phone Sales list is paged by the server, 50 at a time; the other lists still paint 40 of a full list.
test("500 sales orders: the first 50 cards, the next are asked for below, the count still says 500", async () => {
  const rows = Array.from({ length: 500 }, (_, i) => ({ ...listFixture().data[1], id: `so-${i}`, companySOId: `SO-T-${i}` }));
  const html = await renderScreen("src/pages/m/screens/SalesScreen.tsx", "SalesScreen", {
    route: "/m/sales", routePath: "/m/sales", list: { success: true, data: rows },
  });
  assert.equal(new Set(html.match(/SO-T-\d+/g)).size, 50);
  assert.ok(html.includes("Show more (450 more)"));
  assert.match(text(html), /500/);
});

test("every long list paints through the shared piece and keeps totals and select-all on all rows", () => {
  for (const f of ["ModuleListScreen", "SalesScreen", "ProductionScreen", "ProductsScreen", "ServiceCasesScreen", "orders/ServiceOrdersScreen", "orders/LegacyOrderList", "procurement/ProcurementScreen"]) {
    const src = read(`screens/${f}.tsx`);
    assert.match(src, /useMoreRows\(/, f);
    assert.match(src, /<MoreRows /, f);
  }
  assert.match(read("screens/orders/ServiceOrdersScreen.tsx"), /new Set\(shown\.map\(\(r\) => r\.id\)\)/);
});

test("invoice boxes are summed over the rows on screen", () => {
  assert.match(read("screens/invoices/InvoicesScreen.tsx"), /summarize\(shownInvoices, "", today\)/);
});

test("a select with more than 20 choices is a search picker; a short one stays a select; phone and e-mail keyboards", async () => {
  const { FormSheet } = await load("src/pages/m/components/FormSheet.tsx");
  const { createMemoryRouter, RouterProvider } = await import("react-router-dom");
  const opts = (n) => Array.from({ length: n }, (_, i) => ({ value: `v${i}`, label: `Choice ${i}` }));
  const spec = {
    title: "T", initial: {}, submit: async () => ({ ok: true }),
    fields: [
      { name: "long", label: "Long", kind: "select", options: opts(21) },
      { name: "short", label: "Short", kind: "select", options: opts(10) },
      { name: "phone", label: "Phone", kind: "text" },
      { name: "email", label: "Email", kind: "text" },
    ],
  };
  const html = renderToStaticMarkup(h(RouterProvider, { router: createMemoryRouter([{ path: "/", element: h(FormSheet, { open: true, onClose() {}, spec }) }]) }));
  assert.equal(html.match(/<select/g).length, 1);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /type="tel"/);
  assert.match(html, /type="email"/);
  assert.match(html, /position:sticky/);
});

test("stock breakdown: one plain line, the ledger explanation behind More", async () => {
  const { ServerNotices } = await load("src/pages/m/screens/inventory/inv-detail.tsx");
  const { ledgerVsOnHand } = await load("src/lib/stock-breakdown.ts");
  const header = { qtyNote: null, reconciliation: null, valuationNote: null, ledgerVsOnHand: ledgerVsOnHand(1, 0, 0) };
  const html = renderToStaticMarkup(h(ServerNotices, { b: { data: { header } } })).replaceAll("<!-- -->", "");
  assert.ok(text(html).includes("The two stock records differ by 1 piece(s). Stock on hand is 0. Please tell the office."));
  assert.match(html, /<details><summary[^>]*>More<\/summary>The running balance/);
});
