// The page side of "Show older": the pages stay as they were loaded while the open
// list is polled. Renders the real hook with react-dom against an invented server.
import test, { mock } from "node:test";
import assert from "node:assert/strict";

const noop = () => {};
const doc = { nodeType: 9, hidden: false, activeElement: null, body: {}, addEventListener: noop, removeEventListener: noop };
globalThis.document = doc;
globalThis.window = {
  HTMLIFrameElement: class {}, document: doc, addEventListener: noop, removeEventListener: noop,
  setTimeout: (...a) => globalThis.setTimeout(...a), clearTimeout: (id) => globalThis.clearTimeout(id),
};
const container = { nodeType: 1, tagName: "DIV", nodeName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: doc, addEventListener: noop, removeEventListener: noop };

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { useOlderOrders, withOlder } = await import("../src/pages/production/older-orders.ts");

const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };
const order = (id, status = "COMPLETED", more = {}) => ({ id, status, jobCards: [], ...more });
const OPEN_URL = "/open";

async function open(run) {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 11, 27, 3) });
  const asked = [];
  const pages = { "": [["old-1", "old-2"], "c1"], c1: [["old-3", "old-2"], "c2"], c2: [["old-4"], null] };
  const server = { fail: false, hold: null, scope: (ids) => ids.map((id) => order(id, "CANCELLED")) };
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    if (server.hold) await server.hold;
    if (server.fail) return { ok: false, status: 500, json: async () => ({}) };
    const q = new URL(url, "http://x").searchParams;
    if (q.get("scope")) return { ok: true, status: 200, json: async () => ({ success: true, data: server.scope(q.get("scope").split(",")) }) };
    const [ids, nextCursor] = pages[q.get("before") ?? ""];
    return { ok: true, status: 200, json: async () => ({ success: true, data: ids.map((id) => order(id)), nextCursor }) };
  };
  const page = {};
  let set;
  function Page() {
    const [s, setS] = React.useState({ query: null, url: OPEN_URL, open: [order("a", "PENDING"), order("b", "PENDING")], shown: [] });
    set = setS;
    Object.assign(page, useOlderOrders(s.query, s.url, s.open, s.shown));
    page.list = () => withOlder(s.open ?? [], page.rows()).map((o) => o.id);
    return null;
  }
  const root = createRoot(container);
  root.render(React.createElement(Page));
  await settle();
  const change = async (more) => { set((s) => ({ ...s, ...more })); await settle(); };
  const click = async () => { void page.showMore(); await settle(); };
  try {
    await run({ asked, page, server, change, click });
  } finally {
    root.unmount();
    await settle();
    mock.timers.reset();
  }
}
const Q = "/api/production-orders?fields=minimal";

test("nothing is asked before the button; each click adds a page until the last", () => open(async ({ asked, page, change, click }) => {
  assert.deepEqual(asked, []);
  await change({ query: Q });
  assert.deepEqual(asked, [`${Q}&history=1&limit=500`]);
  assert.equal(page.state, "more");
  await click();
  assert.equal(asked[1], `${Q}&history=1&limit=500&before=c1`);
  await click();
  assert.equal(page.state, "all");
  assert.deepEqual(page.list(), ["a", "b", "old-1", "old-2", "old-3", "old-4"], "old-2 came twice and shows once");
}));

test("two quick clicks ask once", () => open(async ({ asked, page, change }) => {
  await change({ query: Q });
  void page.showMore();
  void page.showMore();
  await settle();
  assert.equal(asked.length, 2);
}));

test("an order that is open again shows as the open list has it", () => open(async ({ page, change }) => {
  await change({ query: Q });
  await change({ open: [order("old-1", "IN_PROGRESS"), order("a", "PENDING"), order("b", "PENDING")] });
  assert.deepEqual(page.list(), ["old-1", "a", "b", "old-2"]);
}));

test("an order cancelled while the older ones are shown moves to them, also when the first question fails", () => open(async ({ asked, page, server, change }) => {
  await change({ query: Q });
  server.fail = true;
  await change({ open: [order("a", "PENDING")] });
  assert.equal(asked.at(-1), `${Q}&scope=b`);
  assert.ok(!page.list().includes("b"));
  server.fail = false;
  mock.timers.tick(8_000);
  await settle();
  assert.deepEqual(page.list(), ["a", "b", "old-1", "old-2"]);
  assert.equal(page.rows()[0].status, "CANCELLED");
  const before = asked.length;
  await change({ open: [order("a", "PENDING")] });
  assert.equal(asked.length, before, "asked for once");
}));

test("an order that left the open list but is not finished is not shown as older", () => open(async ({ page, server, change }) => {
  await change({ query: Q });
  server.scope = (ids) => ids.map((id) => order(id, "PENDING"));
  await change({ open: [order("a", "PENDING")] });
  assert.deepEqual(page.list(), ["a", "old-1", "old-2"]);
}));

test("an edit on an older row stays when the open list changes", () => open(async ({ page, change }) => {
  await change({ query: Q });
  await change({ shown: [...page.rows()] });
  const edited = order("old-2", "COMPLETED", { rackingNumber: "R9" });
  await change({ shown: [page.rows()[0], edited] });
  await change({ open: [order("a", "PENDING"), order("b", "IN_PROGRESS")] });
  assert.equal(page.rows().find((o) => o.id === "old-2").rackingNumber, "R9");
}));

test("another filter starts again from its own first page and drops a late answer of the former one", () => open(async ({ asked, page, server, change }) => {
  let answer;
  server.hold = new Promise((r) => (answer = r));
  await change({ query: Q });
  server.hold = null;
  // The first render after a new address still has the former list: its orders did not leave.
  await change({ query: `${Q}&cat=SOFA`, url: "/open-sofa" });
  await change({ open: [order("z", "PENDING")] });
  answer();
  await settle();
  assert.deepEqual(asked, [`${Q}&history=1&limit=500`, `${Q}&cat=SOFA&history=1&limit=500`]);
  assert.deepEqual(page.list(), ["z", "old-1", "old-2"]);
  await change({ query: null });
  assert.deepEqual(page.rows(), []);
}));

test("a page that does not come says so, keeps what is there and can be asked again", () => open(async ({ page, server, change, click }) => {
  await change({ query: Q });
  server.fail = true;
  await click();
  assert.equal(page.state, "failed");
  assert.deepEqual(page.list(), ["a", "b", "old-1", "old-2"]);
  server.fail = false;
  await click();
  assert.equal(page.state, "more");
  assert.ok(page.list().includes("old-3"));
}));
