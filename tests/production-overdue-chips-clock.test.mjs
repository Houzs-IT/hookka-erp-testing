// The overdue chips were asked again with the sheet every 8 s. They now have a
// clock of their own. Renders the real hook with react-dom, on a faked clock.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

globalThis.BroadcastChannel = undefined;
const noop = () => {};
const onVisibility = new Set();
const doc = {
  nodeType: 9, hidden: false, activeElement: null, body: {},
  addEventListener: (type, fn) => { if (type === "visibilitychange") onVisibility.add(fn); },
  removeEventListener: (_type, fn) => onVisibility.delete(fn),
};
globalThis.document = doc;
globalThis.window = {
  HTMLIFrameElement: class {},
  document: doc,
  addEventListener: noop,
  removeEventListener: noop,
  setTimeout: (...a) => globalThis.setTimeout(...a),
  clearTimeout: (id) => globalThis.clearTimeout(id),
  localStorage: { length: 0, getItem: () => null, setItem: noop, removeItem: noop, key: () => null },
};
const container = {
  nodeType: 1, tagName: "DIV", nodeName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml",
  ownerDocument: doc, addEventListener: noop, removeEventListener: noop,
};

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { invalidateCachePrefix } = await import("../src/lib/cached-fetch.ts");
const { useOverdueCounts } = await import("../src/pages/production/use-overdue-counts.ts");

const URL_A = "/api/production-orders/overdue-counts?dept=FOAM";
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };
const show = async (visible) => { doc.hidden = !visible; for (const fn of [...onVisibility]) fn(); await settle(); };
/** Second by second, so effects and answers land in between. */
const wait = async (seconds) => { for (let i = 0; i < seconds; i++) { mock.timers.tick(1000); await settle(); } };

async function open(run) {
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 11, 27, 3) });
  doc.hidden = false;
  const asked = [];
  const server = { status: 200, hold: null };
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    if (server.status !== 200) return { ok: false, status: server.status, headers: new Headers(), text: async () => "{}" };
    if (server.hold) await server.hold;
    const body = JSON.stringify({ success: true, data: { bedframeCount: asked.length } });
    return { ok: true, status: 200, headers: new Headers(), text: async () => body };
  };
  const page = {};
  let setUrl;
  function Page() {
    const [url, set] = React.useState(URL_A);
    setUrl = set;
    Object.assign(page, useOverdueCounts(url));
    return null;
  }
  const root = createRoot(container);
  root.render(React.createElement(Page));
  await settle();
  try {
    await run({ asked, page, server, setUrl: async (u) => { setUrl(u); await settle(); } });
  } finally {
    root.unmount();
    await settle();
    mock.timers.reset();
  }
}

test("asked on opening, then once a minute", () => open(async ({ asked, page }) => {
  assert.deepEqual(asked, [URL_A]);
  await wait(58);
  assert.equal(asked.length, 1, "the 8 s tick of the sheet does not ask");
  await wait(4);
  assert.equal(asked.length, 2);
  await wait(240);
  assert.ok(asked.length >= 5 && asked.length <= 6, `asked ${asked.length} times in five minutes`);
  assert.equal(page.data.data.bedframeCount, asked.length, "the chip shows the last answer");
}));

test("nothing is asked behind another window; back after more than a minute it asks at once", () => open(async ({ asked }) => {
  await show(false);
  await wait(300);
  assert.equal(asked.length, 1);
  await show(true);
  assert.equal(asked.length, 2, "at once");
  await wait(20);
  await show(false);
  await wait(10);
  await show(true);
  assert.equal(asked.length, 2, "30 s old: no new question");
}));

test("the viewer's own saves are one question when the typing stops, past the proxy's stored copy", () => open(async ({ asked, page }) => {
  await wait(10);
  for (let i = 0; i < 4; i++) { page.afterOwnSave(); await wait(2); }
  assert.equal(asked.length, 1, "still typing");
  await wait(6);
  assert.equal(asked.length, 2);
  assert.equal(asked[1], `${URL_A}&fresh=1`);
  // The next ordinary question could still get the old figure from the proxy.
  await wait(62);
  assert.equal(asked.length, 3);
  assert.match(asked[2], /fresh=1/);
  await wait(62);
  assert.equal(asked[3], URL_A, "then ordinary questions again");
}));

test("somebody who never stops typing still gets the figures every minute", () => open(async ({ asked, page }) => {
  for (let i = 0; i < 65; i++) { page.afterOwnSave(); await wait(1); }
  assert.equal(asked.length, 2);
}));

test("a cell saved every 6 s does not become a recount every 6 s", () => open(async ({ asked, page }) => {
  for (let i = 0; i < 10; i++) { page.afterOwnSave(); await wait(6); }
  assert.ok(asked.length >= 3 && asked.length <= 4, `asked ${asked.length} times in a minute`);
  await wait(22);
  assert.match(asked.at(-1), /fresh=1/);
  assert.ok(asked.length <= 5, "the last save is still followed by one question");
}));

test("a failed answer is asked again after 8 s, not after a minute", () => open(async ({ asked, page, server, setUrl }) => {
  server.status = 404;
  await setUrl(`${URL_A}2`);
  assert.equal(asked.length, 2);
  server.status = 200;
  await wait(11);
  assert.equal(asked.length, 3);
  assert.equal(page.data.data.bedframeCount, 3);
  await wait(40);
  assert.equal(asked.length, 3, "then the minute again");
}));

test("a recount that is still running is not cancelled by the next save; the save is asked about after it", () => open(async ({ asked, page, server, setUrl }) => {
  let answer;
  server.hold = new Promise((r) => { answer = r; });
  await setUrl(`${URL_A}3`);
  page.afterOwnSave();
  await wait(28);
  assert.equal(asked.length, 2);
  server.hold = null;
  answer();
  await wait(3);
  assert.equal(asked.length, 3);
  assert.match(asked[2], /fresh=1/);
}));

test("a batch save, which clears the saved lists, asks at once and past the stored copy", () => open(async ({ asked }) => {
  await wait(5);
  invalidateCachePrefix("/api/production-orders");
  await settle();
  assert.deepEqual(asked, [URL_A, `${URL_A}&fresh=1`]);
}));

test("another department asks for its own figures and starts its own minute", () => open(async ({ asked, setUrl }) => {
  await wait(50);
  const b = "/api/production-orders/overdue-counts";
  await setUrl(b);
  assert.deepEqual(asked, [URL_A, b]);
  await wait(55);
  assert.equal(asked.length, 2);
  await wait(8);
  assert.equal(asked.length, 3);
}));

test("the sheet's tick no longer carries the chips; both ways of saving a cell do", () => {
  const page = readFileSync(new URL("../src/pages/production/index.tsx", import.meta.url), "utf8");
  const fetchOrders = page.slice(page.indexOf("const fetchOrders = useCallback("), page.indexOf("}, [refreshOrders]);"));
  assert.ok(fetchOrders.length > 0 && fetchOrders.length < 300);
  assert.doesNotMatch(fetchOrders, /verdue/);
  assert.equal(page.match(/refreshOverdueAfterSave\(\);/g)?.length, 2, "typed cells and direct saves");
});

// Hyperdrive keeps a plain read for 60 s; a read inside a batch is never kept.
test("fresh=1 reads the stored counts and the freshness check inside a batch; an ordinary question does not", async () => {
  const { Hono } = await import("hono");
  const { default: productionOrders } = await import("../src/api/routes/production-orders.ts");
  const ask = async (query) => {
    const plain = [];
    const batched = [];
    const answer = (sql) => ({
      results: /information_schema/.test(sql) ? [{ tableName: "job_cards", columnName: "updated_at" }]
        : /COUNT\(\*\)::bigint/.test(sql) ? [{ t: "2026-12-27T01:00:00.000Z", n: 4 }]
          : /FROM production_overdue_snapshot/.test(sql)
            ? [{ data: '{"data":{"bedframeCount":7}}', built_from: "2026-12-27T01:00:00.000Z", built_at: "2026-12-27T01:00:00.000Z", source_rows: 4 }]
            : [],
    });
    const stmt = (sql) => ({
      sql,
      bind: () => stmt(sql),
      all: async () => (plain.push(sql), answer(sql)),
      first: async () => (plain.push(sql), answer(sql).results[0] ?? null),
      run: async () => ({ success: true }),
    });
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("DB", { prepare: stmt, batch: async (list) => list.map((s) => (batched.push(s.sql), answer(s.sql))) });
      c.set("orgId", "hookka");
      c.set("userRole", "SUPER_ADMIN");
      c.set("userId", "u1");
      await next();
    });
    app.route("/api/production-orders", productionOrders);
    const res = await app.request(`/api/production-orders/overdue-counts${query}`, {}, {});
    assert.equal(res.status, 200);
    assert.equal((await res.json()).data.bedframeCount, 7);
    const own = (list) => list.filter((s) => /production_overdue_snapshot|::bigint/.test(s)).length;
    return { plain: own(plain), batched: own(batched) };
  };
  assert.deepEqual(await ask("?dept=FOAM"), { plain: 2, batched: 0 });
  assert.deepEqual(await ask("?dept=FOAM&fresh=1"), { plain: 0, batched: 2 });
});
