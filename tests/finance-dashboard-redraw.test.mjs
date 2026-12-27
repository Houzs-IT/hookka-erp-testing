// The Financial Dashboard drew all eight charts again for every answer that came in,
// and waited for the server at every opening (27 Dec 2026).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
globalThis.BroadcastChannel = undefined;
const noop = () => {};
const kept = new Map();
globalThis.document = { addEventListener: noop, removeEventListener: noop };
globalThis.window = {
  document: globalThis.document, addEventListener: noop, removeEventListener: noop,
  localStorage: {
    get length() { return kept.size; },
    getItem: (k) => kept.get(k) ?? null,
    setItem: (k, v) => void kept.set(k, v),
    removeItem: (k) => void kept.delete(k),
    key: (i) => [...kept.keys()][i] ?? null,
  },
};
const { ChartFrame } = await import("../src/components/finance/chart-frame.tsx");
const { pictureOf } = await import("../src/components/finance/chart-picture.ts");
const { askAndKeep, keepAnswer, peekCache } = await import("../src/lib/cached-fetch.ts");
const page = readFileSync("src/pages/finance-dashboard.tsx", "utf8").replace(/\r\n/g, "\n");

test("a chart is drawn again only when its own picture changed", () => {
  const months = () => [{ label: "Nov", bar: 5, fc: null }, { label: "Dec", bar: 7, fc: 8 }];
  const at = (rows, hidden, hover) => ({ height: 256, picture: pictureOf(rows, new Set(hidden), hover), children: {} });
  const same = ChartFrame.compare;
  assert.equal(same(at(months(), [], null), at(months(), [], null)), true, "new objects, same figures");
  assert.equal(same(at(months(), [], null), at([...months(), { label: "Jan" }], [], null)), false, "one more month");
  assert.equal(same(at(months(), [], null), at(months(), ["Sofa"], null)), false, "a band taken off");
  assert.equal(same(at(months(), [], null), at(months(), [], 1)), false, "the pointed month");
});

test("every chart of the page sits in the frame and names what it draws, the pointer too", () => {
  assert.doesNotMatch(page, /ResponsiveContainer/);
  const frames = [...page.matchAll(/<ChartFrame height=\{\d+\} picture=\{pictureOf\(([^\n]*)\)\}>/g)].map((m) => m[1]);
  assert.equal(frames.length, (page.match(/<ComposedChart/g) ?? []).length);
  for (const f of frames) assert.match(f, /\bhover\b/);
});

test("the page opens with what the device kept, then asks", () => {
  const effect = page.slice(page.indexOf("const kept = peekCache<DashAnswer>(url)"), page.indexOf("load();\n    return"));
  assert.ok(effect.indexOf("setRows(kept.data.rows)") > 0 && effect.indexOf("setRows(kept.data.rows)") < effect.indexOf("askAndKeep<DashAnswer>(url)"));
  assert.match(page, /showCash\(peekCache<CashAnswer>/);
  assert.match(page, /peekCache<KeptBs>\(keptBsKey\(\)\)/);
  assert.doesNotMatch(page, /askAndKeep[^\n]*accounting\/pl\?/, "a month's whole books are not kept");
});

test("a good answer is kept, a failure leaves the copy, a refusal takes it away", async () => {
  const say = (status, body) => { globalThis.fetch = async () => ({ ok: status < 400, status, json: async () => body }); };
  say(200, { success: true, data: 1 });
  await askAndKeep("/api/x");
  assert.deepEqual(peekCache("/api/x"), { success: true, data: 1 });
  say(500, { success: false, error: "no" });
  assert.equal((await askAndKeep("/api/x")).error, "no");
  assert.equal(peekCache("/api/x").data, 1);
  say(403, { success: false });
  await askAndKeep("/api/x");
  assert.equal(peekCache("/api/x"), null);
  keepAnswer("/api/x#page", { figures: 3 });
  assert.equal(peekCache("/api/x#page").figures, 3);
});
