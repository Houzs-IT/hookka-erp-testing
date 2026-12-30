// A screen with nothing to show says why and gives a way on: no zero count while a list loads,
// no 176000% for a department with no capacity, no "no match" when nothing was typed.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));

const React = await import("react");
globalThis.React = React; // tsx compiles these components with the classic JSX transform
const { renderToStaticMarkup } = await import("react-dom/server");
const { MemoryRouter } = await import("react-router-dom");
const { ToastProvider } = await import("../src/components/ui/toast.tsx");
const { DataGrid } = await import("../src/components/ui/data-grid.tsx");
const { bomListEmptyText, againstCapacity } = await import("../src/lib/screen-words.ts");
const { errorText } = await import("../src/pages/meetings/kit.ts");
const { humanizeError, UNCLEAR_SAVE } = await import("../src/lib/humanize-error.ts");
const { StatusTabStrip } = await import("../src/components/ui/status-tab-strip.tsx");

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const grid = (props) =>
  renderToStaticMarkup(
    React.createElement(MemoryRouter, null, React.createElement(ToastProvider, null,
      React.createElement(DataGrid, { keyField: "id", columns: [{ key: "name", label: "Name" }], data: [], ...props }))),
  ).replace(/<!-- -->/g, "");

test("a list opening for the first time shows a dash, not a zero", () => {
  const html = grid({ loading: true });
  assert.match(html, />— records</);
  assert.match(html, /— total records/);
  assert.doesNotMatch(html, /Record 1 of|0 of 0|0 total records/);
});

test("a list that already has rows keeps its counts while it refreshes", () => {
  const html = grid({ loading: true, data: [{ id: "a", name: "A" }, { id: "b", name: "B" }] });
  assert.match(html, />2 of 2 records</);
  assert.match(html, /Record 1 of 2/);
  assert.match(html, /2 total records/);
});

test("a list that failed to load shows no count and offers Retry", () => {
  const html = grid({ error: "The server is busy.", onRetry: () => {} });
  assert.match(html, /— total records/);
  assert.doesNotMatch(html, /Record 1 of|0 of 0/);
  assert.match(html, />Retry</);
});

test("an empty list says No records, never Record 1 of 0", () => {
  const html = grid({ emptyMessage: "Nothing is ready for delivery yet." });
  assert.match(html, />No records</);
  assert.match(html, /Nothing is ready for delivery yet\./);
  assert.doesNotMatch(html, /Record 1 of/);
});

test("the BOM product list tells no products apart from no match", () => {
  const base = { total: 4, failed: false, search: "", pendingOnly: false, category: "ALL" };
  assert.equal(bomListEmptyText({ ...base, total: 0 }), "No products yet.");
  assert.equal(bomListEmptyText({ ...base, total: 0, failed: true }), "Couldn't load the products.");
  assert.equal(bomListEmptyText({ ...base, search: "zz" }), "No products match your search");
  assert.equal(bomListEmptyText({ ...base, category: "SOFA" }), "No products in this category.");
  assert.equal(bomListEmptyText({ ...base, pendingOnly: true }), "No products here are waiting for a BOM.");
});

test("a figure against a capacity that was never recorded is a dash", () => {
  assert.equal(againstCapacity("176000%", 0), "—");
  assert.equal(againstCapacity("82%", 480), "82%");
  const src = read("src/pages/planning/index.tsx");
  assert.doesNotMatch(src, />\s*\(\{dept\.\w+ScopeUtilization\}%\)/);
});

test("the meetings page never prints the browser's own words", () => {
  assert.equal(errorText(new TypeError("Failed to fetch")), "Network problem — please check your connection and try again.");
  assert.equal(errorText(new Error("That time is taken.")), "That time is taken.");
});

test("a save that timed out still says it may already be saved", () => {
  // What api-client.ts throws when a save runs out of time.
  const late = new DOMException(UNCLEAR_SAVE, "AbortError");
  assert.equal(humanizeError(late, "Network error. Check your connection and try again."), UNCLEAR_SAVE);
  assert.equal(errorText(late), UNCLEAR_SAVE);
  assert.equal(humanizeError(new DOMException("signal is aborted without reason", "AbortError")), "That took too long. Please try again.");
});

test("a tab whose count could not be read shows a dash, a real zero stays 0", () => {
  const html = renderToStaticMarkup(React.createElement(StatusTabStrip, {
    tabs: [{ key: "a", label: "Planning", count: null }, { key: "b", label: "Delivered", count: 0 }],
    value: "a", onChange: () => {}, moneyLabel: "Value",
  })).replace(/<!-- -->/g, "");
  assert.match(html, /Planning \(—\)/);
  assert.match(html, /Delivered \(0\)/);
});

test("Planning does not call unread orders 'no capacity recorded'", () => {
  const src = read("src/pages/planning/index.tsx");
  assert.match(src, /!loading && ordersUnread && /);
  for (const t of ["capacity", "loading"]) assert.ok(src.includes(`!loading && !ordersUnread && activeTab === "${t}"`), t);
  assert.match(src, /activeTab === "tracker" && !trackerLoading && !trackerRead && \(\s*<LoadFailed/);
  assert.match(src, /\{trackerRead && activeTab === "tracker" && /);
});

test("a blocked dashboard section says what to do", () => {
  const src = read("src/pages/dashboards/dashboard-prototype.tsx");
  assert.match(src, /You do not have access to this section\. Ask an administrator\./);
  assert.doesNotMatch(src, />Under maintenance</);
});

test("sales order and products draw their frame while loading", () => {
  for (const p of ["src/pages/sales/detail.tsx", "src/pages/products/index.tsx"]) {
    assert.match(read(p), /<FrameCard title=/, p);
  }
});
