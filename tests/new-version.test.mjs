// A new version loads by itself only when that costs nobody anything: not over typed text, a picked file, an
// unsaved form, an open camera or dialog, or a save on its way; not within two hours of the last load; and never
// twice for the same version.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import ts from "typescript";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));

const heard = new Map();
const listen = (name, fn) => void heard.set(name, [...(heard.get(name) ?? []), fn]);
const unlisten = (name, fn) => void heard.set(name, (heard.get(name) ?? []).filter((f) => f !== fn));
const tell = (name, event = {}) => {
  event.type ??= name;
  (heard.get(name) ?? []).forEach((fn) => fn(event));
};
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
const busyRule = await import("../src/lib/busy.ts");
const saves = await import("../src/lib/saves-in-flight.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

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
  busyRule.screenIs?.(""); // a new load starts untouched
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
  const input = field(t, "file", "");
  tell("click", { target: input }); // the camera app comes to the front, so the page is hidden
  await page.away(130_000);
  await page.pass(11 * 60_000);
  assert.equal(reloads, 0, "before the picture arrives");
  input.value = "C:\\fakepath\\a.jpg";
  tell("change", { target: input });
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

/** A button or a link on the page. */
const tapOn = (tagName, inside = "") => ({ tagName, closest: (q) => (inside && q.includes(inside) ? {} : null) });

/** The worker page's own clock-in, run with a camera that answers at once and a phone that is slow to say where it is. */
function clockIn(sent, more = {}) {
  const page = read("src/pages/worker/index.tsx");
  const from = page.indexOf("async function handleClock(");
  const source =
    (page.match(/^const LOCATION_WAIT_MS = .*$/m)?.[0] ?? "") +
    "\n" +
    page.slice(from, page.indexOf("\n  }\n", from) + 4);
  let located;
  const deps = {
    ...saves,
    setClocking() {}, setClockErr() {}, setLocState() {}, setLocPopup() {}, reportPerf() {},
    t: (k) => k, workerError: (_t, e) => e, locState: "granted", from: "", to: "",
    capturePunchPhoto: async () => "data:image/jpeg;base64,x",
    getPunchLocation: () => new Promise((r) => { located = r; }),
    workerFetch: async (url) => { sent.push(url); return { ok: true, json: async () => ({ success: true }) }; },
    refreshToday: async () => {}, refreshHistory: async () => {},
    ...more,
  };
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const run = new Function(...Object.keys(deps), `${js}; return handleClock;`)(...Object.values(deps));
  return { run, locate: () => located({ lat: 1, lng: 2 }) };
}

test("a clock-in waiting for the phone's location is not cut by a page change", async (t) => {
  const page = await shell(t);
  const sent = [];
  const punch = clockIn(sent);
  const done = punch.run("CLOCK_IN");
  await settle();
  await page.move("/m/more");
  await page.pass(8_000);
  assert.equal(reloads, 0, "the punch has not been sent yet");
  punch.locate();
  await done;
  assert.deepEqual(sent, ["/api/worker/clock"]);
  await page.pass(1_000);
  assert.equal(reloads, 1, "sent: now the new version may load");
});

test("a location question nobody answers does not hold the save open for ever", async (t) => {
  const page = await shell(t);
  const sent = [];
  let popup = false;
  const punch = clockIn(sent, { getPunchLocation: () => new Promise(() => {}), setLocPopup: (v) => { popup = v; } });
  const done = punch.run("CLOCK_IN");
  await settle();
  await page.pass(59_000);
  assert.equal(saves.savesInFlight(), 1, "a slow answer is still waited for");
  await page.pass(2_000);
  assert.equal(saves.savesInFlight(), 0);
  await done;
  assert.equal(popup, true, "the worker is told to turn on location");
  assert.deepEqual(sent, [], "no punch without a location");
});

test("a file field that stays in the frame does not hold the tab for ever", async (t) => {
  const page = await shell(t);
  const input = field(t, "file", "");
  tell("click", { target: input }); // the attach button; the picker is cancelled
  await page.move("/m/more");
  assert.equal(reloads, 1);
});

test("a file field emptied after the pick holds nothing by itself", async (t) => {
  const page = await shell(t);
  const input = field(t, "file", "C:\\fakepath\\a.jpg");
  tell("change", { target: input });
  input.value = ""; // moved into the panel's own list, which declares itself
  await page.move("/m/more");
  assert.equal(reloads, 1);
});

test("once anything was done on a screen, it is not reloaded where it stands", async (t) => {
  for (const [name, event] of [
    ["click", { target: tapOn("BUTTON") }],
    ["paste", { target: tapOn("DIV") }],
    ["drop", { target: tapOn("DIV") }],
    ["keydown", { target: tapOn("INPUT") }],
  ]) {
    await t.test(name, async (t) => {
      const page = await shell(t);
      tell(name, event);
      await page.away(120_000);
      await page.pass(11 * 60_000);
      assert.equal(reloads, 0);
      await page.move("/m/more"); // another screen: nothing was done on it
      assert.equal(reloads, 1);
    });
  }
});

test("a recipient added to a list by button survives time away", async (t) => {
  const page = await shell(t);
  const box = field(t, "text", "a@b.c");
  tell("input", { target: box });
  box.value = "";
  tell("click", { target: tapOn("BUTTON") });
  await page.away(121_000);
  assert.equal(reloads, 0);
});

test("following a link, a key outside a field, and the bar's own buttons are not work", async (t) => {
  const page = await shell(t);
  tell("click", { target: tapOn("SPAN", "a[href]") });
  tell("click", { target: tapOn("BUTTON", "data-new-version-bar") });
  tell("keydown", { target: tapOn("BODY") });
  await page.away(120_000);
  assert.equal(reloads, 1);
});

test("Refresh now asks only when something could be lost", async (t) => {
  const page = await shell(t);
  tell("click", { target: tapOn("BUTTON") });
  doc.activeElement = { tagName: "INPUT" };
  assert.equal(busyRule.couldLose(), false);
  tell("input", { target: field(t, "text", "half") });
  assert.equal(busyRule.couldLose(), true);
  assert.ok(page);
});

test("the card rests above the tabs, and the page and its docked buttons keep clear of it", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { NewVersionBar } = await import("../src/components/new-version-bar.tsx");
  const { ConfirmProvider } = await import("../src/components/ui/confirm-dialog.tsx");
  const draw = (props) =>
    renderToStaticMarkup(React.createElement(ConfirmProvider, null, React.createElement(NewVersionBar, props)));
  assert.match(draw({}), /Update ready.*Update now.*aria-label="Later"/s);
  assert.match(draw({ place: "phoneApp" }), /bottom-\[calc\(var\(--m-tabbar-bottom\)\+var\(--m-tabbar-h\)\+8px\)\]/);
  assert.match(draw({ place: "worker" }), /bottom-\[calc\(var\(--worker-tabs-h,57px\)\+8px\)\]/);
  assert.match(read("src/components/new-version-bar.tsx"), /setProperty\("--update-card-h"/);
  assert.match(read("src/pages/m/theme-vars.css"), /--m-tabbar-top: [^;]*var\(--update-card-h, 0px\)/);
  assert.match(read("src/pages/m/MobileLayout.tsx"), /paddingBottom: [\s\S]{0,600}<NewVersionBar place=/);
  assert.match(read("src/layouts/WorkerLayout.tsx"), /\[padding-bottom:calc\(7rem\+var\(--update-card-h,0px\)\)\][\s\S]*<NewVersionBar\s+place="worker"/);
  assert.match(read("src/pages/worker/tasks.tsx"), /bottom-\[calc\(var\(--worker-tabs-h,57px\)\+var\(--update-card-h,0px\)\)\]/);
  // Every bar of actions that rests at the bottom of a page stands above the card.
  for (const f of ["src/components/ui/bulk-action-bar.tsx", "src/pages/bom.tsx", "src/pages/planning/index.tsx", "src/pages/planning/mrp-phone.tsx", "src/pages/production/index.tsx", "src/pages/production/components/BatchActionToolbar.tsx"]) {
    assert.match(read(f), /(fixed|sticky) [^"]*bottom-\[calc\([^"]*var\(--update-card-h,0px\)\)\]/, f);
  }
  assert.match(read("src/pages/m/card-tables.css"), /\[data-bulk-bar\] \{ bottom: calc\([^;]*var\(--update-card-h, 0px\)\)/);
});

test("the pages that keep a draft only in memory declare it", () => {
  for (const file of [
    "src/components/assistant/AssistantSlideOver.tsx",
    "src/pages/settings/EmailReports.tsx",
    "src/pages/settings/AiBriefSettings.tsx",
    "src/pages/inventory/fabrics.tsx",
    "src/components/user-permissions-panel.tsx",
  ]) assert.match(read(file), /useUnsaved\(/, file);
});
