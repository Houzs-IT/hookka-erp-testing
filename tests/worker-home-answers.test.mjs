// The worker's Home page, drawn for real: the punch button is free as soon as today's card
// is back, a dropped line at opening is asked once more, and neither holds up a punch.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
// The camera's picture and the timing beacon are not the subject. Registered last, so asked first.
const stubs = {
  "@/lib/image-compress": "export const compressImage = async () => 'data:image/jpeg;base64,AA==';",
  "@/lib/fe-rum": "export const reportPerf = (m, v) => (globalThis.__perf ??= []).push([m, v]);",
};
register(`data:text/javascript,${encodeURIComponent(`
  const stubs = ${JSON.stringify(stubs)};
  export const resolve = (s, c, next) => (s in stubs ? { url: "data:text/javascript," + encodeURIComponent(stubs[s]), shortCircuit: true } : next(s, c));
`)}`);

// A page just big enough for React to draw into.
const noop = () => {};
function node(nodeType, name) {
  return {
    nodeType, nodeName: name, tagName: name, childNodes: [], parentNode: null, ownerDocument: doc,
    style: { setProperty: noop }, namespaceURI: "http://www.w3.org/1999/xhtml",
    addEventListener: noop, removeEventListener: noop, setAttribute: noop, removeAttribute: noop,
    appendChild(c) { c.parentNode?.removeChild(c); c.parentNode = this; this.childNodes.push(c); return c; },
    insertBefore(c, before) { c.parentNode?.removeChild(c); c.parentNode = this; this.childNodes.splice(this.childNodes.indexOf(before), 0, c); return c; },
    removeChild(c) { this.childNodes.splice(this.childNodes.indexOf(c), 1); c.parentNode = null; return c; },
    remove() { this.parentNode?.removeChild(this); },
    get firstChild() { return this.childNodes[0] ?? null; },
    set textContent(v) { this.childNodes = v === "" ? [] : [Object.assign(node(3, "#text"), { nodeValue: String(v) })]; },
    get textContent() { return this.nodeType === 3 ? this.nodeValue : this.childNodes.map((c) => c.textContent).join(""); },
  };
}
const doc = { nodeType: 9, addEventListener: noop, removeEventListener: noop, activeElement: null, hidden: false };
doc.createElement = (tag) => {
  const el = node(1, tag.toUpperCase());
  // The camera: a picture is taken as soon as it is opened.
  if (tag === "input") el.click = () => { el.files = [{}]; queueMicrotask(() => el.onchange?.()); };
  return el;
};
doc.createElementNS = (_ns, tag) => doc.createElement(tag);
doc.createTextNode = (text) => Object.assign(node(3, "#text"), { nodeValue: text });
doc.createComment = () => node(8, "#comment");
doc.body = node(1, "BODY");
doc.documentElement = node(1, "HTML");

const kept = new Map();
const storage = {
  get length() { return kept.size; }, key: (i) => [...kept.keys()][i] ?? null,
  getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, String(v)), removeItem: (k) => void kept.delete(k),
};
globalThis.BroadcastChannel = undefined;
globalThis.document = doc;
globalThis.localStorage = storage;
globalThis.window = { HTMLIFrameElement: class {}, document: doc, localStorage: storage, location: { pathname: "/worker", search: "" }, addEventListener: noop, removeEventListener: noop, dispatchEvent: noop };
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "test", geolocation: { getCurrentPosition: (ok) => ok({ coords: { latitude: 1, longitude: 2 } }) } } });
// The three seconds before the second asking, shortened.
const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => { const t = realTimeout(fn, ms === 3000 ? 40 : ms, ...rest); if (ms > 1000 && ms !== 3000) t.unref(); return t; };
Object.assign(window, { setTimeout: globalThis.setTimeout, clearTimeout, setInterval, clearInterval });

const React = await import("react");
globalThis.React = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router-dom");
const { default: Home } = await import("../src/pages/worker/index.tsx");

const answer = (body, status = 200) => ({ ok: status < 400, status, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) });
const today = (attendance) => ({ success: true, data: { date: new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10), worker: { id: "w1", empNo: "E1", name: "Test Worker", departmentCode: "FOAM" }, attendance, pending: 0, inProgress: 0, doneToday: 0, doneByDept: {}, earningsSen: 0 } });
const punchedIn = { clockIn: "07:46", clockOut: null, workingMinutes: 0, status: "PRESENT" };
const never = () => new Promise(() => {});

let calls = [];
let server = {};
globalThis.fetch = async (url, init) => {
  const path = String(url).split("?")[0].replace("/api/worker/", "");
  calls.push(init?.method === "POST" ? `POST ${path}` : path);
  return (server[path] ?? never)();
};
const count = (what) => calls.filter((c) => c === what).length;

const all = (el) => [el, ...el.childNodes.flatMap(all)];
const until = async (ok, what) => {
  for (let i = 0; i < 300; i++) { if (ok()) return; await new Promise((r) => realTimeout(r, 10)); }
  assert.fail(what);
};
const pause = () => new Promise((r) => realTimeout(r, 150));
function open() {
  kept.clear(); calls = [];
  const box = doc.createElement("div");
  const root = createRoot(box);
  root.render(React.createElement(MemoryRouter, null, React.createElement(Home)));
  const button = (words) => all(box).find((n) => n.tagName === "BUTTON" && n.textContent.toLowerCase().includes(words.toLowerCase()));
  const propsOf = (el) => el[Object.keys(el).find((k) => k.startsWith("__reactProps"))];
  return { text: () => box.textContent, button, disabled: (words) => propsOf(button(words)).disabled, tap: (words) => propsOf(button(words)).onClick(), close: () => root.unmount() };
}

test("after a clock in the button is free while the month's figures are still on the way", async () => {
  let att = null;
  server = { today: () => answer(today(att)), history: never, clock: () => ((att = punchedIn), answer({ success: true })) };
  const page = open();
  await until(() => page.button("Clock In"), "drawn");
  let month;
  server.history = () => new Promise((r) => { month = r; });
  page.tap("Clock In");
  await until(() => page.button("Clock Out") && !page.disabled("Clock Out"), "Clock Out stayed locked");
  assert.match(page.text(), /07:46/);
  assert.equal(count("POST clock"), 1);
  assert.equal(globalThis.__perf.at(-1)[0], "punch_location_ms");
  const range = { from: "2026-12-01", to: "2026-12-30" };
  month(answer({ success: true, data: { range, daily: [], attendance: [], completed: [], totals: { days: 1, workedMinutes: 600, productionMinutes: 0, overtimeMinutes: 0, completedCount: 0, efficiencyPct: 0 } } }));
  await until(() => page.text().includes("Working Hours10"), "the figures of the month arrive after");
  page.close();
});

test("a dropped line at opening is asked once more and the card shows", async () => {
  let n = 0;
  server = { today: () => { if (n++ === 0) throw new TypeError("Failed to fetch"); return answer(today(null)); } };
  const page = open();
  await until(() => page.button("Clock In"), "the card");
  await pause();
  assert.equal(count("today"), 2);
  page.close();
});

test("a line that stays dead is asked twice, then it says so", async () => {
  server = { today: () => { throw new TypeError("Failed to fetch"); } };
  const page = open();
  await until(() => page.button("Try again"), "the message");
  await pause();
  assert.equal(count("today"), 2);
  page.close();
});

test("a server's error and a refused sign-in are not asked again", async () => {
  for (const reply of [() => answer({ success: false }, 401), () => ({ ...answer(null, 502), json: async () => { throw new SyntaxError("not JSON"); } })]) {
    server = { today: reply };
    const page = open();
    await until(() => page.button("Try again"), "the message");
    await pause();
    assert.equal(count("today"), 1);
    page.close();
  }
});

test("leaving during the wait sends nothing more", async () => {
  server = { today: () => { throw new TypeError("Failed to fetch"); } };
  const page = open();
  await until(() => count("today") === 1, "asked");
  await new Promise((r) => realTimeout(r, 5));
  page.close();
  await pause();
  assert.equal(count("today"), 1);
});

test("a punch with no answer reads today once before it says so", async () => {
  server = { today: () => answer(today(null)), clock: () => { throw new TypeError("Failed to fetch"); } };
  const page = open();
  await until(() => page.button("Clock In"), "drawn");
  server.today = () => { throw new TypeError("Failed to fetch"); };
  calls = [];
  page.tap("Clock In");
  await until(() => /check above/i.test(page.text()), "punch unclear");
  assert.equal(count("today"), 1);
  await pause();
  assert.equal(count("today"), 1);
  assert.equal(count("POST clock"), 1);
  page.close();
});
