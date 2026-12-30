// The worker app opened every page on "Loading..." and asked for everything again (owner 2026-12-26: My Pay,
// History and Team are slow on every opening), and after a release each phone reloaded itself at once, also in
// the middle of a punch. A page now opens with what the phone showed last, never with another worker's figures,
// and a new version waits for a quiet moment.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));

const store = new Map();
const heard = new Map();
const listen = (name, fn) => void heard.set(name, [...(heard.get(name) ?? []), fn]);
const unlisten = (name, fn) => void heard.set(name, (heard.get(name) ?? []).filter((f) => f !== fn));
const tell = (name) => (heard.get(name) ?? []).forEach((fn) => fn({}));
const localStorage = {
  get length() { return store.size; },
  key: (i) => [...store.keys()][i] ?? null,
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => void store.set(k, String(v)),
  removeItem: (k) => void store.delete(k),
};
const noop = () => {};
const doc = {
  nodeType: 9, addEventListener: listen, removeEventListener: unlisten, activeElement: null, body: {}, hidden: false,
  querySelectorAll: () => [{ src: "https://erp/assets/index-one.js" }],
};
let reloads = 0;
globalThis.localStorage = localStorage;
globalThis.document = doc;
globalThis.window = {
  HTMLIFrameElement: class {}, document: doc, addEventListener: listen, removeEventListener: unlisten, dispatchEvent: noop, localStorage,
  location: { reload: () => { reloads += 1; }, pathname: "/worker", search: "", hash: "", origin: "https://erp" },
  setInterval: (...a) => setInterval(...a), clearInterval: (id) => clearInterval(id),
  setTimeout: (...a) => setTimeout(...a), clearTimeout: (id) => clearTimeout(id),
};
const container = () => ({
  nodeType: 1, tagName: "DIV", nodeName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml",
  ownerDocument: doc, addEventListener: noop, removeEventListener: noop,
});
// What the version before 2026-12-26 left on the phone: nobody's name on it.
store.set("hookka.worker.todayCache", '{"worker":{"name":"Ali"}}');

const React = await import("react");
globalThis.React = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, useNavigate } = await import("react-router-dom");
const { useWorkerAnswer } = await import("../src/pages/worker/use-worker-answer.ts");
const { useDay } = await import("../src/pages/worker/use-day.ts");
const { OutsourceTaskTile } = await import("../src/pages/worker/outsource-task-tile.tsx");
const { onlyOfToday, saveWorkerCopy, signedInWorker, workerCopy } = await import("../src/lib/worker-copies.ts");
const { forgetApiCache } = await import("../src/lib/local-store.ts");
const { clearWorkerAuth } = await import("../src/layouts/WorkerLayout.tsx");
const { useAutoUpdateOnNavigate } = await import("../src/lib/use-version-check.ts");
const { saveEnded, saveStarted } = await import("../src/lib/saves-in-flight.ts");

const signIn = (id) => store.set("hookka.worker.me", JSON.stringify({ id, name: id }));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (ok) => {
  // By the clock: 200 turns of 5 ms are 3 s on Windows and 1 s on Linux, shorter than the page's own second try.
  for (const end = Date.now() + 10_000; !ok() && Date.now() < end;) await wait(5);
  assert.ok(ok(), "never happened");
};
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
const answer = (body, status = 200) => ({ ok: status < 300, status, json: async () => body });
const copies = () => [...store.keys()].filter((k) => k.startsWith("hookka.worker.copy:"));

const PAY = "/api/worker/payslips";
const read = (v) => (typeof v?.net === "number" ? v.net : null);
/** Draw a page that shows `path`; `seen` is what stood on the screen, "..." while there was nothing. */
function open(path) {
  const page = { path, seen: [] };
  const root = createRoot(container(), { onUncaughtError: noop });
  function Page() {
    page.now = useWorkerAnswer(page.path, read);
    const shown = page.now.loading ? "..." : page.now.data;
    if (page.seen.at(-1) !== shown) page.seen.push(shown);
    return null;
  }
  page.draw = () => root.render(React.createElement(Page));
  page.close = () => root.unmount();
  page.draw();
  return page;
}

test("a page opens with what the phone showed last, then with the server's answer", async () => {
  assert.equal(store.has("hookka.worker.todayCache"), false, "a copy without a name on it is gone");
  signIn("w1");
  globalThis.fetch = async () => answer({ net: 100 });
  const first = open(PAY);
  await until(() => first.now?.data === 100);
  first.close();
  assert.deepEqual(first.seen, ["...", 100]);

  globalThis.fetch = async () => answer({ net: 120 });
  const second = open(PAY);
  await until(() => second.now?.data === 120);
  assert.deepEqual(second.seen, [100, 120], "no waiting line in between");

  // Another month the phone has not seen: a waiting line, not this month's figures.
  second.path = "/api/worker/payslips?month=11";
  globalThis.fetch = async () => answer({ net: 90 });
  second.draw();
  await until(() => second.now.data === 90);
  assert.deepEqual(second.seen, [100, 120, "...", 90]);
  second.close();
});

test("without a connection the last figures stay; without any the page says why and goes on by itself", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let asked = 0;
  let fail = () => { throw new TypeError("Failed to fetch"); };
  globalThis.fetch = async () => { asked += 1; return fail(); };
  const page = open(PAY);
  await settle();
  assert.equal(page.now.failed, false, "weak wifi: one more try before it says so");
  t.mock.timers.tick(3_000);
  await settle();
  assert.equal(asked, 2);
  assert.equal(page.now.failed, true);
  assert.deepEqual(page.seen, [120]);

  page.path = "/api/worker/never-seen";
  fail = () => answer({ error: "boom" }, 503);
  page.draw();
  await settle();
  assert.equal(page.now.loading, true);
  t.mock.timers.tick(3_000);
  await settle();
  assert.equal(asked, 4);
  assert.deepEqual([page.now.data, page.now.loading, page.now.lost], [null, false, "busy"]);

  // Back in the wifi, nobody touched the phone.
  fail = () => answer({ net: 7 });
  tell("online");
  await settle();
  assert.equal(page.now.data, 7);
  tell("online");
  await settle();
  assert.equal(asked, 5, "nothing is asked again when all is there");
  page.close();
});

test("figures the server is making again are asked for once more, and a failed second look changes nothing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  signIn("w1");
  let asked = 0;
  const replies = [() => answer({ net: 10, renewing: true }), () => answer({ net: 11, renewing: true })];
  globalThis.fetch = async () => { const say = replies[asked]; asked += 1; return say(); };
  let page = open("/api/worker/renewed");
  await settle();
  assert.deepEqual([page.now.data, asked], [10, 1], "shown at once");
  t.mock.timers.tick(3_000);
  await settle();
  assert.deepEqual(page.seen, ["...", 10, 11], "replaced in place");
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(asked, 2, "once, however busy the server is");
  page.close();

  replies.push(() => answer({ net: 12, renewing: true }), () => answer({ error: "boom" }, 503), () => answer({ net: 13, renewing: true }));
  page = open("/api/worker/renewed");
  await settle();
  t.mock.timers.tick(3_000);
  await settle();
  assert.deepEqual([page.now.data, asked], [12, 4], "the figures stay");
  page.close();

  // Left before the second look: nothing is asked for a page nobody sees.
  page = open("/api/worker/renewed");
  await settle();
  page.close();
  t.mock.timers.tick(3_000);
  await settle();
  assert.equal(asked, 5);
  forgetApiCache();
  saveWorkerCopy("w1", PAY, { net: 7 });
});

test("what a worker may no longer see goes, also from the phone", async () => {
  globalThis.fetch = async () => answer({ success: false, error: "Leaders only" }, 403);
  const page = open(PAY);
  await until(() => page.now?.failed);
  assert.equal(page.now.data, null);
  assert.equal(page.now.refused, "Leaders only");
  assert.equal(workerCopy(PAY), null);
  page.close();
});

test("no worker is ever shown what another one read", async () => {
  signIn("w1");
  saveWorkerCopy("w1", PAY, { net: 100 });
  signIn("w2");
  assert.equal(workerCopy(PAY), null);

  // Asked by w2, answered after w3 signed in on the same phone.
  let reply;
  globalThis.fetch = () => new Promise((r) => { reply = r; });
  const page = open(PAY);
  await until(() => reply);
  signIn("w3");
  reply(answer({ net: 222 }));
  await until(() => page.now.data === 222);
  page.close();
  assert.equal(workerCopy(PAY), null);

  signIn("w1");
  clearWorkerAuth(); // sign-out, or a refused token
  assert.deepEqual(copies(), []);
  assert.equal(signedInWorker(), "");
  saveWorkerCopy("", PAY, { net: 1 });
  assert.deepEqual(copies(), []);
});

test("copies: four days, thirty of them, and none after a crash", (t) => {
  signIn("w1");
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 20) });
  saveWorkerCopy("w1", "old", { net: 1 });
  t.mock.timers.tick(4 * 24 * 3600_000);
  assert.deepEqual(workerCopy("old"), { net: 1 });
  t.mock.timers.tick(1);
  assert.equal(workerCopy("old"), null);
  for (let i = 0; i < 31; i++) {
    t.mock.timers.tick(1);
    saveWorkerCopy("w1", `m${i}`, { net: i });
  }
  assert.equal(copies().length, 30);
  assert.equal(workerCopy("m0"), null, "the oldest go first");
  assert.deepEqual(workerCopy("m30"), { net: 30 });
  forgetApiCache();
  assert.deepEqual(copies(), []);
});

test("a new morning never shows yesterday's punch, also on a phone left open overnight", async (t) => {
  // 07:40 on the 27th in Malaysia is still the 26th in UTC.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-26T22:00:00+08:00") });
  const evening = { date: "2026-12-26", worker: { id: "w1" }, attendance: { clockIn: "07:55", clockOut: "20:00" }, deptDay: { rows: [1] }, pending: 3, inProgress: 1, doneToday: 9, doneByDept: { WEBBING: 9 }, earningsSen: 500 };
  assert.equal(onlyOfToday(evening, "2026-12-26"), evening);

  let day;
  const root = createRoot(container(), { onUncaughtError: noop });
  root.render(React.createElement(() => { day = useDay(); return null; }));
  await settle();
  assert.equal(day, "2026-12-26");
  doc.hidden = true; tell("visibilitychange");
  t.mock.timers.setTime(Date.parse("2026-12-27T07:40:00+08:00"));
  await settle();
  assert.equal(day, "2026-12-26", "nothing moves while the phone is away");
  doc.hidden = false; tell("visibilitychange");
  await settle();
  assert.equal(day, "2026-12-27");
  root.unmount();

  const morning = onlyOfToday(evening, day);
  assert.deepEqual(morning, { date: "2026-12-27", worker: { id: "w1" }, attendance: null, deptDay: null, pending: 0, inProgress: 0, doneToday: 0, doneByDept: {}, earningsSen: 0 });
});

test("a new version waits: not under the worker's hands, not while a save is on its way", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1_000_000_000_000 });
  let live = "one";
  let usedAt = Date.now();
  globalThis.fetch = async () => ({ ok: true, text: async () => `<script type="module" src="/assets/index-${live}.js">` });
  let go;
  function Shell() {
    go = useNavigate();
    useAutoUpdateOnNavigate(undefined, QUIET);
    return null;
  }
  const QUIET = { awayMs: 120_000, idleMs: 600_000, usedAt: () => usedAt };
  const start = async () => {
    reloads = 0;
    const root = createRoot(container(), { onUncaughtError: (e) => { throw e; } });
    root.render(React.createElement(MemoryRouter, { initialEntries: ["/worker/scan"] }, React.createElement(Shell)));
    await settle();
    return root;
  };
  const pass = async (ms) => {
    for (let left = ms; left > 0; left -= 30_000) { t.mock.timers.tick(Math.min(30_000, left)); await settle(); }
  };
  const away = async (ms) => {
    doc.hidden = true; tell("visibilitychange");
    await pass(ms);
    doc.hidden = false; tell("visibilitychange");
    await settle();
  };

  // In use: scanning without touching the screen, then a photo for the punch.
  live = "one";
  let root = await start();
  live = "two";
  for (let i = 0; i < 25; i++) { usedAt = Date.now(); await pass(60_000); }
  await away(20_000);
  assert.equal(reloads, 0);
  // The next page brings it, once the save has its answer.
  saveStarted();
  go("/worker/pay");
  await settle();
  assert.equal(reloads, 0);
  saveEnded();
  t.mock.timers.tick(300);
  assert.equal(reloads, 1);
  root.unmount();

  // Out of the pocket.
  live = "one";
  root = await start();
  live = "two";
  await away(120_000);
  assert.ok(reloads >= 1);
  root.unmount();

  // Left lying with the screen on.
  live = "one";
  root = await start();
  tell("pointerdown");
  live = "two";
  await pass(9 * 60_000);
  assert.equal(reloads, 0);
  await pass(2 * 60_000);
  assert.ok(reloads >= 1);
  root.unmount();
});

test("asking again keeps the figure on the screen, asks what it is told to and keeps the copy under the page's own name", async () => {
  signIn("w-count");
  let url = PAY;
  const ask = () => url;
  const asked = [];
  let reply = answer({ net: 5 });
  globalThis.fetch = async (path) => { asked.push(path); return reply; };
  const seen = [];
  let now;
  const root = createRoot(container(), { onUncaughtError: noop });
  function Page() {
    now = useWorkerAnswer(PAY, read, ask);
    const shown = now.loading ? "..." : now.data;
    if (seen.at(-1) !== shown) seen.push(shown);
    return null;
  }
  root.render(React.createElement(Page));
  await until(() => now?.data === 5);

  url = `${PAY}?saved=1500`;
  reply = answer({ net: 6 });
  now.again();
  await until(() => now.data === 6);
  assert.deepEqual(seen, ["...", 5, 6], "no blank in between");
  assert.equal(asked.at(-1), url);
  assert.equal(workerCopy(PAY)?.net, 6);

  // The server is down: the figure stays.
  reply = answer({}, 503);
  now.again();
  await until(() => now.failed);
  assert.equal(now.data, 6);
  assert.deepEqual(seen, ["...", 5, 6]);
  root.unmount();
});

test("Home asks for outsource papers once a day from a worker who gets none, and always from one who does", async () => {
  const PAPERS = "/api/worker/outsource-issues";
  let asked = 0;
  let reply = answer({ success: false, code: "NOT_OUTSOURCE_WORKER" }, 403);
  globalThis.fetch = async () => { asked++; return reply; };
  // Just enough of an element to draw the tile on.
  const node = () => ({ ...container(), style: {}, setAttribute: noop, appendChild: noop, removeChild: noop, insertBefore: noop });
  Object.assign(doc, { createElement: node, createElementNS: node, createTextNode: node });
  const home = async () => {
    const root = createRoot(node(), { onUncaughtError: (e) => { throw e; } });
    root.render(React.createElement(MemoryRouter, null, React.createElement(OutsourceTaskTile)));
    await settle();
    await wait(20);
    root.unmount();
  };

  signIn("w-factory");
  await home();
  assert.equal(asked, 1);
  await home();
  await home();
  assert.equal(asked, 1, "the server has said so today");

  // Made an outsource worker during the day: the task page got papers, Home shows them again.
  saveWorkerCopy("w-factory", PAPERS, { data: { incomplete: [], completedRecent: [] } });
  await home();
  assert.equal(asked, 2);

  // The next worker on the same phone, and a server that is down, are not "none".
  signIn("w-outsource");
  reply = answer({}, 503);
  await home();
  reply = answer({ data: { incomplete: [], completedRecent: [] } });
  await home();
  await home();
  assert.ok(asked >= 5, String(asked));

  // Yesterday's word is not today's.
  signIn("w-later");
  saveWorkerCopy("w-later", "no-outsource-papers", "2020-01-01");
  const before = asked;
  await home();
  assert.equal(asked, before + 1);
});

// Last in this file: once a file has failed, that stays so until the page reloads.
test("a file that failed with no screen waiting for it: the page reloads at the next page change, not before", async () => {
  const { holdReload, reloadAtPageChange } = await import("../src/lib/reload-hold.ts");
  globalThis.fetch = async () => ({ ok: true, text: async () => "" });
  reloads = 0;
  let go;
  function Shell() {
    go = useNavigate();
    useAutoUpdateOnNavigate();
    return null;
  }
  const root = createRoot(container(), { onUncaughtError: (e) => { throw e; } });
  root.render(React.createElement(MemoryRouter, { initialEntries: ["/sales/1"] }, React.createElement(Shell)));
  await settle();
  reloadAtPageChange();
  await settle();
  assert.equal(reloads, 0);
  const release = holdReload();
  go("/worker/scan");
  await settle();
  assert.equal(reloads, 0, "a scan is open");
  release();
  go("/sales");
  await settle();
  assert.equal(reloads, 1);
  root.unmount();
});
