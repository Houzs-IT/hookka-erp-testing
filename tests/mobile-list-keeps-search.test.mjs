// mobile-list-keeps-search.test.mjs — BUG-2026-12-01-647.
// On the phone, Sales Orders and Delivery Orders lost the search (and Sales its
// chip / filters / sort) after "open a document → Back": the list unmounts and
// plain useState started empty. They now live in the URL via useUrlViewState.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decodeView, encodeView } from "../src/pages/m/lib/use-url-view-state.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const def = { q: "", chip: "all", filters: {}, sort: { key: "hookkaExpectedDD", dir: "asc" } };

test("a list view round-trips through the URL", () => {
  const view = {
    q: "SO-2607-129",
    chip: "IN_PRODUCTION",
    filters: { customerName: { type: "text", contains: "lim" }, hookkaExpectedDD: { type: "date", from: "2026-11-01", to: null } },
    sort: { key: "totalSen", dir: "desc" },
  };
  assert.deepEqual(decodeView(encodeView(view, def), def), view);
});

test("the default leaves no param, and bad input falls back to the default", () => {
  assert.equal(encodeView(def, def), "");
  assert.deepEqual(decodeView(null, def), def);
  assert.deepEqual(decodeView("not json", def), def);
  assert.deepEqual(decodeView("[1,2]", def), def);
  // An older link with only some keys keeps the defaults for the rest.
  assert.deepEqual(decodeView(JSON.stringify({ q: "sofa" }), def), { ...def, q: "sofa" });
});

test("plain text is stored as is", () => {
  assert.equal(encodeView("DO-2612-001", ""), "DO-2612-001");
  assert.equal(encodeView("", ""), "");
  assert.equal(decodeView("DO-2612-001", ""), "DO-2612-001");
});

test("both list screens keep their view in the URL", () => {
  const sales = read("src/pages/m/screens/SalesScreen.tsx");
  assert.match(sales, /useUrlViewState<SalesView>\("v", \{/);
  assert.doesNotMatch(sales, /const \[q, setQ\] = useState\(/);
  assert.doesNotMatch(sales, /const \[chip, setChip\] = useState\(/);
  assert.doesNotMatch(sales, /const \[filters, setFilters\] = useState/);
  const del = read("src/pages/m/screens/delivery/DeliveryScreen.tsx");
  assert.match(del, /const \[q, setQ\] = useUrlViewState<string>\("q", ""\);/);
  // History is replaced, not pushed: typing must not fill the Back stack.
  assert.match(read("src/pages/m/lib/use-url-view-state.ts"), /\{ replace: true \}/);
});
