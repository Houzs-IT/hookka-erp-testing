// A new version loads by itself only when that costs nobody anything: not over typed text, a picked file, an
// unsaved form, an open camera or dialog, or a save on its way; not within two hours of the last load; and never
// twice for the same version.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));

const heard = new Map();
const listen = (name, fn) => void heard.set(name, [...(heard.get(name) ?? []), fn]);
const unlisten = (name, fn) => void heard.set(name, (heard.get(name) ?? []).filter((f) => f !== fn));
const tell = (name, event = {}) => (heard.get(name) ?? []).forEach((fn) => fn(event));
const session = new Map();
let refused = false;
const refuse = () => { if (refused) throw new Error("refused"); };
globalThis.sessionStorage = {
  getItem: (k) => { refuse(); return session.get(k) ?? null; },
  setItem: (k, v) => { refuse(); session.set(k, String(v)); },
};
let dialogs = [];
const doc = {
  nodeType: 9, addEventListener: listen, removeEventListener: unlisten, activeElement: null, body: {}, hidden: false,
  querySelectorAll: (q) => (q.startsWith("script") ? [{ src: "https://erp/assets/index-old.js" }] : dialogs),
};
let reloads = 0;
let address = "/m/sales?view=open";
globalThis.document = doc;
globalThis.window = {
  HTMLIFrameElement: class {}, document: doc, addEventListener: listen, removeEventListener: unlisten,
  dispatchEvent: (e) => tell(e.type, e),
  location: { reload: () => { reloads += 1; }, get href() { return address; }, set href(v) { address = v; } },
  setInterval: (...a) => setInterval(...a), clearInterval: (id) => clearInterval(id),
  setTimeout: (...a) => setTimeout(...a), clearTimeout: (id) => clearTimeout(id),
};
const container = () => ({
  nodeType: 1, tagName: "DIV", nodeName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml",
  ownerDocument: doc, addEventListener() {}, removeEventListener() {},
});

const React = await import("react");
globalThis.React = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, useNavigate } = await import("react-router-dom");
const { useAutoUpdateOnNavigate } = await import("../src/lib/use-version-check.ts");
const { useUnsaved } = await import("../src/lib/use-nav-guard.ts");
const { saveEnded, saveStarted } = await import("../src/lib/saves-in-flight.ts");
const { closeCamera, openCamera } = await import("../src/lib/scan/open-camera.ts");

const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
const LOADED = Math.round(performance.timeOrigin);
const HOUR = 3_600_000;
let release = 0;

/** A shell that has been open for `age`, with a newer version published on the site. */
async function shell(t, { age = 3 * HOUR, unsaved = false, keep = false, live } = {}) {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: LOADED + age });
  if (!keep) session.clear();
  reloads = 0;
  dialogs = [];
  refused = false;
  doc.hidden = false;
  doc.activeElement = null;
  const version = live ?? `r${++release}`;
  globalThis.fetch = async () => ({ ok: true, text: async () => `<script type="module" src="/assets/index-${version}.js">` });
  const page = { version };
  function Shell() {
    page.go = useNavigate();
    useUnsaved(unsaved);
    page.ready = useAutoUpdateOnNavigate();
    return null;
  }
  const root = createRoot(container(), { onUncaughtError: (e) => { throw e; } });
  root.render(React.createElement(MemoryRouter, { initialEntries: ["/m/sales"] }, React.createElement(Shell)));
  await settle();
  t.after(() => root.unmount());
  page.pass = async (ms) => {
    for (let left = ms; left > 0; left -= 30_000) { t.mock.timers.tick(Math.min(30_000, left)); await settle(); }
  };
  page.away = async (ms) => {
    doc.hidden = true; tell("visibilitychange");
    await page.pass(ms);
    doc.hidden = false; tell("visibilitychange");
    await settle();
  };
  page.move = async (to) => { page.go(to); await settle(); };
  return page;
}

/** A field on the page, typed in or with a file picked; gone from the page at the end of the test. */
function field(t, type, value) {
  const el = { type, value, tagName: "INPUT", isConnected: true };
  t.after(() => { el.isConnected = false; });
  return el;
}

/** Every quiet moment in turn: back after two minutes, ten idle minutes, another page. */
async function everyMoment(page) {
  await page.away(120_000);
  await page.pass(11 * 60_000);
  await page.move("/m/more");
}

test("back after 2 minutes away: loads, on the same screen", async (t) => {
  const page = await shell(t);
  assert.equal(page.ready, true, "the bar is shown");
  await page.away(60_000);
  assert.equal(reloads, 0, "one minute is not enough");
  await page.away(120_000);
  assert.equal(reloads, 1);
  assert.equal(address, "/m/sales?view=open", "a reload, not a move");
});

test("10 minutes without use: loads; a scroll counts as use", async (t) => {
  const page = await shell(t);
  await page.pass(9 * 60_000);
  tell("scroll");
  await page.pass(9 * 60_000);
  assert.equal(reloads, 0);
  await page.pass(2 * 60_000);
  assert.equal(reloads, 1);
});

test("the next page loads it", async (t) => {
  const page = await shell(t);
  await page.move("/m/more");
  assert.equal(reloads, 1);
});

test("typed text survives", async (t) => {
  const page = await shell(t);
  tell("input", { target: field(t, "text", "half a sentence") });
  await everyMoment(page);
  assert.equal(reloads, 0);
});

test("a picked file survives, also while the camera app is in front", async (t) => {
  const page = await shell(t);
  tell("click", { target: field(t, "file", "") });
  await everyMoment(page);
  assert.equal(reloads, 0);
});

test("a declared unsaved form, an open dialog, an open camera and the cursor in a field survive", async (t) => {
  await t.test("unsaved form", async (t) => {
    const page = await shell(t, { unsaved: true });
    await everyMoment(page);
    assert.equal(reloads, 0);
  });
  await t.test("dialog", async (t) => {
    const page = await shell(t);
    dialogs = [{ closest: () => null }];
    await everyMoment(page);
    assert.equal(reloads, 0);
    dialogs = [{ closest: () => ({}) }]; // a closed panel, marked hidden
    await page.away(120_000);
    assert.equal(reloads, 1);
  });
  await t.test("camera", async (t) => {
    const page = await shell(t);
    const track = { readyState: "live", stop() { this.readyState = "ended"; } };
    const before = globalThis.navigator.mediaDevices;
    Object.defineProperty(globalThis.navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: async () => ({ getTracks: () => [track], getVideoTracks: () => [track] }) },
    });
    t.after(() => Object.defineProperty(globalThis.navigator, "mediaDevices", { configurable: true, value: before }));
    const stream = await openCamera();
    await everyMoment(page);
    assert.equal(reloads, 0);
    closeCamera(stream);
    await page.away(120_000);
    assert.equal(reloads, 1);
  });
  await t.test("cursor in a field", async (t) => {
    const page = await shell(t);
    doc.activeElement = { tagName: "TEXTAREA" };
    await page.away(120_000);
    await page.pass(11 * 60_000);
    assert.equal(reloads, 0);
  });
});

test("a save on its way is not cut", async (t) => {
  const page = await shell(t);
  saveStarted();
  await page.move("/m/more");
  await page.pass(5_000);
  assert.equal(reloads, 0);
  saveEnded();
  t.mock.timers.tick(300);
  assert.equal(reloads, 1);
});

test("a reload that waits for a save gives up once the person taps or types", async (t) => {
  const page = await shell(t);
  saveStarted();
  await page.move("/m/more");
  tell("keydown");
  saveEnded();
  await page.pass(5_000);
  assert.equal(reloads, 0);
});

test("no second reload within 2 hours of the last load", async (t) => {
  const page = await shell(t, { age: HOUR });
  await everyMoment(page);
  assert.equal(reloads, 0);
  assert.equal(page.ready, true, "the bar is still shown");
});

test("still old after the reload: that version is not tried again", async (t) => {
  let live;
  await t.test("first", async (t) => {
    const page = await shell(t);
    live = page.version;
    await page.move("/m/more");
    assert.equal(reloads, 1);
  });
  await t.test("the same old page again", async (t) => {
    const page = await shell(t, { keep: true, live });
    await everyMoment(page);
    assert.equal(reloads, 0);
    assert.equal(page.ready, true);
  });
});

test("where the tab cannot remember, it never reloads by itself", async (t) => {
  const page = await shell(t);
  refused = true;
  await everyMoment(page);
  assert.equal(reloads, 0);
});
