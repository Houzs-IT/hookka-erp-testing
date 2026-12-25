// The first paint stops carrying what it does not show: the charts library stays
// out of the screens everyone loads, a worker downloads one language, and the
// office phone's shell is listed for the service worker.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { chartEdges } from "../scripts/check-bundle-size.mjs";

const read = (f) => readFileSync(f, "utf8").replace(/\r\n/g, "\n");
const i18n = await import(new URL("../src/lib/worker-i18n.ts", import.meta.url).href);

test("React and clsx have their own chunk, so charts does not swallow them", () => {
  const config = read("vite.config.ts");
  assert.match(config, /name: 'react-core', test: \/node_modules\[\\\\\/\]\(react\|scheduler\|clsx\)\[\\\\\/\]\/, priority: 3/);
  assert.match(config, /name: 'react-dom', test: [^\n]*priority: 2/);
  assert.match(config, /fileName: 'm-assets\.json'/);
});

test("the build check names a screen that imports charts", () => {
  const edge = 'import{t}from"./charts-AAAAAAAA.js";';
  assert.deepEqual(chartEdges({ "index-a.js": edge, "sidebar-b.js": 'import"./utils-c.js"', "WorkerLayout-d.js": edge, "kpi-e.js": edge }), [
    "index-a.js",
    "WorkerLayout-d.js",
  ]);
  // loading it on demand is fine
  assert.deepEqual(chartEdges({ "index-a.js": 'import("./charts-AAAAAAAA.js")' }), []);
});

test("a missing language file leaves English, never a blank, and is asked for again", async () => {
  await i18n.loadWorkerLang("ms", () => Promise.reject(new Error("offline")));
  assert.equal(i18n.translateFor("ms", "nav.home"), "Home");
  await i18n.loadWorkerLang("ms", async () => ({ "nav.home": "Utama" }));
  assert.equal(i18n.translateFor("ms", "nav.home"), "Utama");
  assert.equal(i18n.translateFor("ms", "nav.scan"), "Scan", "a word the file lacks");
});

test("only English is built into the app", () => {
  const src = read("src/lib/worker-i18n.ts");
  assert.doesNotMatch(src, /import\([^)]*worker-lang/);
  for (const lang of ["ms", "zh", "my"]) assert.ok(src.includes(`new URL('./worker-lang-${lang}.json', import.meta.url)`), lang);
});
