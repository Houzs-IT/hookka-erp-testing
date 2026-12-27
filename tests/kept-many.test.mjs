// A figure made of several answers (Output & Cost: revenue of four months, salary
// rates of four months) shows the copies of the last visit at once. It used to wait
// for the server at every opening. Real hooks in a real React root.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
globalThis.BroadcastChannel = undefined;
const noop = () => {};
const doc = { nodeType: 9, addEventListener: noop, removeEventListener: noop, activeElement: null, body: {} };
const kept = new Map();
globalThis.document = doc;
globalThis.window = {
  HTMLIFrameElement: class {}, document: doc, addEventListener: noop, removeEventListener: noop,
  localStorage: {
    get length() { return kept.size; },
    key: (i) => [...kept.keys()][i] ?? null,
    getItem: (k) => kept.get(k) ?? null,
    setItem: (k, v) => void kept.set(k, String(v)),
    removeItem: (k) => void kept.delete(k),
  },
};
doc.createElement = (tag) => ({
  nodeType: 1, tagName: tag.toUpperCase(), nodeName: tag.toUpperCase(), namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: doc, style: {}, childNodes: [],
  addEventListener: noop, removeEventListener: noop, appendChild: noop, insertBefore: noop, removeChild: noop, setAttribute: noop, removeAttribute: noop,
});
const React = await import("react");
globalThis.React = React;
const { createRoot } = await import("react-dom/client");
const { useKeptMany, statusOfAnswers } = await import("../src/lib/use-kept-many.ts");
const { useProductionRevenue } = await import("../src/pages/dashboards/use-production-revenue.ts");

const until = async (ok, what) => {
  for (let i = 0; i < 500; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 10)); }
  assert.fail(what);
};
const settle = () => new Promise((r) => setTimeout(r, 60));

let server = () => ({ status: 200, body: { success: true } });
let asked = [];
globalThis.fetch = async (url) => {
  asked.push(String(url));
  const { status, body } = await server(String(url));
  const text = JSON.stringify(body);
  return { ok: status < 400, status, headers: new Headers(), text: async () => text, json: async () => body };
};
/** Opens a card with this hook; `draws` is what each drawing had. */
function open(hook) {
  const draws = [];
  const root = createRoot(doc.createElement("div"));
  root.render(React.createElement(function Card() { draws.push(hook()); return null; }));
  return { draws, last: () => draws.at(-1), close: () => root.unmount() };
}
const urls = ["/api/test/m1", "/api/test/m2"];
const values = (r) => r?.answers?.map((a) => a.data?.v ?? null) ?? null;

test("the second opening shows the figures in its first drawing and asks behind them", async () => {
  asked = [];
  server = (u) => ({ status: 200, body: { success: true, v: u.endsWith("1") ? 1 : 2 } });
  const first = open(() => useKeptMany(urls));
  await until(() => values(first.last())?.join() === "1,2", "first answers");
  first.close();

  let let_go;
  const slow = new Promise((r) => { let_go = r; });
  server = async (u) => { await slow; return { status: 200, body: { success: true, v: u.endsWith("1") ? 1 : 3 } }; };
  asked = [];
  const again = open(() => useKeptMany(urls));
  await settle();
  assert.deepEqual(values(again.draws[0]), [1, 2], "shown before the server has answered");
  assert.equal(asked.length, 2, "and asked all the same");
  let_go();
  await until(() => values(again.last())?.join() === "1,3", "the changed figure lands");
  again.close();
});

test("the same answer again changes nothing on screen", async () => {
  server = (u) => ({ status: 200, body: { success: true, v: u.endsWith("1") ? 1 : 3 } });
  const card = open(() => useKeptMany(urls));
  await until(() => card.draws.length > 0, "drawn");
  const before = card.draws[0].answers;
  await settle();
  assert.equal(card.last().answers, before);
  card.close();
});

test("a failed read leaves the figures, a refused one takes them away, and without a copy it is said", async () => {
  server = () => ({ status: 500, body: { success: false, error: "down" } });
  const failed = open(() => useKeptMany(urls));
  await settle();
  assert.deepEqual(values(failed.last()), [1, 3]);
  assert.equal(statusOfAnswers(failed.last().answers), "ready");
  failed.close();
  const never = open(() => useKeptMany(["/api/test/never"]));
  await until(() => statusOfAnswers(never.last()?.answers ?? null) === "error", "an error, not an empty month");
  never.close();
  server = () => ({ status: 403, body: { success: false, error: "no" } });
  const refused = open(() => useKeptMany(urls));
  await until(() => statusOfAnswers(refused.last()?.answers ?? null) === "denied", "refused");
  refused.close();
});

test("production revenue of several months opens from the copies", async () => {
  server = (u) => {
    const ym = u.slice(-7);
    return { status: 200, body: { success: true, revenue: [{ bucket: `${ym}-01`, production: { total: 500, bedframe: 300, sofa: 200 } }], departments: [{ code: "SEW", byBucket: [{ total: 7, bedframe: 7, sofa: 0 }] }] } };
  };
  const months = ["2026-01", "2026-02"];
  const one = open(() => useProductionRevenue(months));
  await until(() => one.last()?.byDay.size === 2, "both months");
  one.close();
  server = () => new Promise(noop);
  const two = open(() => useProductionRevenue(months));
  await settle();
  assert.equal(two.draws[0].byDay.get("2026-02-01").total, 500);
  assert.equal(two.draws[0].dept.get("SEW").get("2026-01-01").total, 7);
  two.close();
});

test("no card of the dashboards waits for something it does not show", () => {
  const read = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
  assert.match(read("src/pages/dashboards/OperationsView.tsx"), /\{sub === "production" && \(\n\s*<>\n\s*<CostingPanel /, "Output & Cost opens without the Operations feed");
  for (const f of ["dashboards/use-production-revenue.ts", "dashboards/use-labour-cost.ts", "m/screens/dashboard/ops-data.ts", "m/screens/dashboard/emp-data.ts", "m/screens/orders/ServiceOrdersScreen.tsx"]) {
    assert.doesNotMatch(read(`src/pages/${f}`), /cachedFetchJson/, f);
  }
});
