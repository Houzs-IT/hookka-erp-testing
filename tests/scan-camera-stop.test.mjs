// The camera goes off by itself: nothing scanned for three minutes, or the app was
// away for five. The page has to hear of it: the office phone's lists kept their
// scanner "open" and the scan icon did nothing until the page was left.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));

const noop = () => {};
const heard = {};
const timers = [];
const element = () => ({ nodeType: 1, tagName: "DIV", nodeName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: doc, addEventListener: noop, removeEventListener: noop, dataset: {}, style: {}, setAttribute: noop, getContext: () => null });
const doc = {
  nodeType: 9, hidden: false, activeElement: null, body: {}, createElement: element,
  addEventListener: (what, told) => { heard[what] = told; }, removeEventListener: noop,
};
globalThis.document = doc;
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = noop;
globalThis.window = {
  document: doc, HTMLIFrameElement: class {}, addEventListener: noop, removeEventListener: noop,
  setTimeout: (run, ms) => timers.push({ run, ms }),
};
const track = { readyState: "live", kind: "video", stop: noop, addEventListener: noop, removeEventListener: noop, getCapabilities: () => ({}), getSettings: () => ({}), applyConstraints: async () => {} };
const stream = { active: true, getTracks: () => [track], getVideoTracks: () => [track] };
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "test", mediaDevices: { getUserMedia: async () => stream, enumerateDevices: async () => [] } } });

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { useScanCamera } = await import("../src/lib/scan/use-scan-camera.ts");
const settle = () => new Promise((done) => setTimeout(done, 30));
/** A busy computer needs longer than one short wait. */
async function until(isSo) {
  for (let i = 0; i < 300 && !isSo(); i++) await settle();
}

/** A page with the camera open. */
async function openPage() {
  timers.length = 0;
  const page = { stopped: 0, camera: null };
  const video = { ...element(), readyState: 0, videoWidth: 0, play: async () => {}, pause: noop };
  function Page() {
    const camera = useScanCamera({ many: false, onCode: () => "done", onNoCamera: noop, onSelfStop: () => page.stopped++ });
    camera.picture.video.current = video;
    React.useEffect(() => { page.camera = camera; });
    return null;
  }
  const root = createRoot(element());
  root.render(React.createElement(Page));
  await until(() => page.camera);
  void page.camera.start();
  await until(() => page.camera.shown && timers.some((t) => t.ms === 3 * 60_000));
  assert.equal(page.camera.shown, true);
  return { page, root };
}

test("nothing scanned for three minutes: the camera is off and the page knows", async () => {
  const { page, root } = await openPage();
  timers.find((t) => t.ms === 3 * 60_000).run();
  await until(() => !page.camera.shown);
  assert.deepEqual([page.camera.shown, page.stopped], [false, 1]);
  root.unmount();
});

test("another app for more than five minutes: the same; a short look away is not", async () => {
  const { page, root } = await openPage();
  const real = Date.now;
  const away = async (ms) => {
    doc.hidden = true;
    heard.visibilitychange();
    await settle();
    const from = real();
    Date.now = () => from + ms;
    doc.hidden = false;
    heard.visibilitychange();
    Date.now = real;
    await settle();
  };
  await away(60_000);
  assert.deepEqual([page.camera.shown, page.stopped], [true, 0]);
  await away(6 * 60_000);
  await until(() => !page.camera.shown);
  assert.deepEqual([page.camera.shown, page.stopped], [false, 1]);
  root.unmount();
});

test("closed by the person: nobody is told", async () => {
  const { page, root } = await openPage();
  page.camera.stop();
  await until(() => !page.camera.shown);
  assert.deepEqual([page.camera.shown, page.stopped], [false, 0]);
  root.unmount();
});

test("the office phone's scanner closes with its camera", () => {
  assert.match(readFileSync("src/pages/m/components/ScanSheet.tsx", "utf8"), /onSelfStop: onClose,/);
});
