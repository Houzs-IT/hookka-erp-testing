// Drawing every row of a long list at once froze Payments (419 rows) for 0.9 s and
// the General Ledger (848 rows in one account) for 0.7 s. Long lists that are not
// windowed draw their first rows; the rest follows while scrolling.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import React, { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";

globalThis.React = React;
register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { DataGrid } = await import("../src/components/ui/data-grid.tsx");
const { useIncrementalList } = await import("../src/components/ui/incremental-list.tsx");
const { MemoryRouter } = await import("react-router-dom");
const { ToastProvider } = await import("../src/components/ui/toast.tsx");

const rows = (n) => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, no: `PV-${i}`, amt: 100, kind: i % 2 ? "A" : "B" }));
const columns = [{ key: "no", label: "No", type: "text" }, { key: "amt", label: "Amount", type: "currency", total: "sum" }];
const draw = (n, props = {}) => renderToStaticMarkup(
  h(MemoryRouter, null, h(ToastProvider, null, h(DataGrid, { columns, data: rows(n), keyField: "id", ...props }))));
const drawn = (html) => (html.match(/PV-\d+/g) ?? []).length;

function withObserver(fn) {
  const had = globalThis.IntersectionObserver;
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} };
  try { return fn(); } finally { globalThis.IntersectionObserver = had; }
}

test("a long grid draws its first rows, says how many follow and totals all of them", () => withObserver(() => {
  const html = draw(419);
  assert.equal(drawn(html), 50);
  assert.match(html, /369 more below/);
  assert.match(html, /RM 419\.00/);
  assert.match(html, /419 shown of 419/);
}));

test("a short grid and a grouped grid are drawn whole", () => withObserver(() => {
  assert.equal(drawn(draw(80)), 80);
  assert.doesNotMatch(draw(80), /more below/);
  assert.equal(drawn(draw(200, { groupBy: "kind" })), 200);
}));

test("a browser that cannot tell what is in view gets every row", () => {
  assert.equal(drawn(draw(419)), 419);
});

test("the list hook: off means every item", () => withObserver(() => {
  const Show = (p) => { const l = useIncrementalList(p); return h("b", null, `${l.count} ${l.hasMore}`); };
  assert.equal(renderToStaticMarkup(h(Show, { total: 848 })), "<b>50 true</b>");
  assert.equal(renderToStaticMarkup(h(Show, { total: 848, enabled: false })), "<b>848 false</b>");
}));
