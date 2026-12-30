// Stock take and adjustments on a phone: loading and failed are never shown as "nothing", and a unit factor can be set.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React, { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";

globalThis.React = React; // the loader compiles the screens with the classic runtime
const { loadState } = await import("../src/pages/inventory/load-state.ts");
const { AdjustmentsPhone } = await import("../src/pages/inventory/adjustments-phone.tsx");
const { StockTakeSteps, UsageCards } = await import("../src/pages/inventory/stock-take-phone.tsx");

const row = { uid: "a", kind: "RM", direction: "IN", qty: "", unitCost: "", reason: "FOUND", notes: "", picked: null, fixed: null, lists: null, shelf: null, itemId: "" };
const show = (over) => renderToStaticMarkup(h(AdjustmentsPhone, {
  load: { items: "ready", lists: "ready", history: "ready" }, onRetry() {}, onDuplicate() {}, rows: [row], items: [], reasons: [], busy: false, ready: 0, canSave: true,
  onKind() {}, onPatch() {}, onList() {}, onRemove() {}, onAdd() {}, onDamaged() {}, onSet: null, onSave() {}, history: [], ...over,
}));

test("a list that is loading or failed says so, never that there is nothing", () => {
  assert.equal(loadState(true, "x"), "ready");
  assert.equal(loadState(false, "x"), "failed");
  assert.equal(loadState(false, null), "loading");
  const loading = show({ load: { items: "loading", lists: "ready", history: "loading" }, canSave: null });
  assert.match(loading, /Loading (<!-- -->)?the history/);
  assert.match(loading, /Loading (<!-- -->)?the items/);
  assert.doesNotMatch(loading, /No adjustments yet|can look but not save/);
  const failed = show({ load: { items: "ready", lists: "ready", history: "failed" } });
  assert.match(failed, /Could not load (<!-- -->)?the history[\s\S]*Try again/);
  assert.doesNotMatch(failed, /No adjustments yet/);
  assert.match(show({}), /No adjustments yet/);
  assert.match(show({ canSave: false }), /can look but not save/);
});

test("a chosen row can be duplicated, as on the computer", () => {
  assert.match(show({ rows: [{ ...row, itemId: "m1" }] }), />Duplicate</);
  assert.doesNotMatch(show({}), />Duplicate</);
});

test("the step tiles say a dash until the numbers are read", () => {
  const steps = (p) => renderToStaticMarkup(h(StockTakeSteps, { step: 1, onStep() {}, ...p }));
  const unread = steps({ items: null, counted: undefined, differences: null });
  assert.doesNotMatch(unread, /Not yet|0 items/);
  assert.match(steps({ items: 4, counted: null, differences: 0 }), /Not yet/);
});

test("the unit factor can be set from a card", () => {
  const usage = { code: "R1", description: "Roll", uom: "m", opening: 0, purchased: 100, purchasedRaw: 2, factor: 50, closing: 0, usage: 100, flags: [] };
  const cards = (factor) => renderToStaticMarkup(h(UsageCards, { rows: [usage], note: () => "", fmt: String, factor }));
  assert.match(cards({ edit: null, setEdit() {}, save: async () => {} }), /Change/);
  assert.match(cards({ edit: { code: "R1", value: "50" }, setEdit() {}, save: async () => {} }), />Save</);
  assert.doesNotMatch(cards(null), /<button/);
  // The count of differences ignores what "Show" is set to.
  const src = readFileSync(new URL("../src/pages/inventory/stock-take.tsx", import.meta.url), "utf8");
  assert.match(src, /differences=\{saved && usage \? usageRows\(filterUsage\(usage, types, "all"\)\)/);
});
