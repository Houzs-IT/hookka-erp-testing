// "The server did not answer" is not "nobody has saved this yet". A settings screen that mixes the two offers its
// starting values, and one press of Save writes them over the real ones.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

let answer = () => Promise.resolve(new Response("{}", { status: 200 }));
const sent = [];
globalThis.fetch = (url, init) => {
  sent.push({ url: String(url), method: init?.method ?? "GET", body: init?.body });
  return answer();
};
const store = new Map();
globalThis.window = {};
globalThis.BroadcastChannel = undefined; // an open one keeps this process from ending
globalThis.localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => void store.set(k, String(v)),
  removeItem: (k) => void store.delete(k),
  key: (i) => [...store.keys()][i] ?? null,
  get length() { return store.size; },
};
const { fetchKvConfig, flushKvConfig, kvConfigRead, patchKvConfig, peekKvConfig, readKvConfig, SETTINGS_NOT_READ, subscribeKvConfig, subscribeKvConfigSaveError } = await import("../src/lib/kv-config.ts");

const says = (body, status = 200) => () => Promise.resolve(new Response(JSON.stringify(body), { status }));
const writes = () => sent.filter((s) => s.method === "PUT");

beforeEach(() => {
  sent.length = 0;
  answer = says({ success: true, data: null });
});

test("one setting: its value, or null only when the server says nobody has saved it", async () => {
  answer = says({ success: true, data: { pct: 6 } });
  assert.deepEqual(await readKvConfig("gst_rate_pct"), { pct: 6 });
  answer = says({ success: true, data: null });
  assert.equal(await readKvConfig("gst_rate_pct"), null);
});

test("a setting that could not be read is an error, never null", async () => {
  for (const reply of [says({ error: "x" }, 500), says({ error: "x" }, 403), says({ success: false }), () => Promise.reject(new TypeError("Failed to fetch"))]) {
    answer = reply;
    await assert.rejects(readKvConfig("gst_rate_pct"));
  }
});

test("part of a shared setting is not saved while the rest of it has not been read", async () => {
  answer = says({ error: "x" }, 500);
  assert.equal(await fetchKvConfig("shared-a"), null);
  assert.equal(kvConfigRead("shared-a"), false);
  assert.equal(patchKvConfig("shared-a", { units: ["ROLL"] }), false);
  assert.equal(await flushKvConfig("shared-a"), false, "nothing was saved");
  assert.equal(writes().length, 0);
  assert.equal(peekKvConfig("shared-a"), null);
});

test("once it has been read, the part is saved together with everything else in it", async () => {
  answer = says({ success: true, data: { sizes: ["K", "Q"] } });
  await fetchKvConfig("shared-b");
  assert.equal(kvConfigRead("shared-b"), true);
  assert.equal(patchKvConfig("shared-b", { units: ["ROLL"] }), true);
  answer = says({ success: true });
  await flushKvConfig("shared-b");
  assert.deepEqual(writes().map((w) => JSON.parse(w.body)), [{ sizes: ["K", "Q"], units: ["ROLL"] }]);
});

test("a setting nobody has saved yet can be started", async () => {
  await fetchKvConfig("shared-c");
  assert.equal(patchKvConfig("shared-c", { units: ["ROLL"] }), true);
  answer = says({ success: true });
  await flushKvConfig("shared-c");
  assert.deepEqual(writes().map((w) => JSON.parse(w.body)), [{ units: ["ROLL"] }]);
});

test("a save the server refuses is told in words, and the saved value is back on screen", async () => {
  answer = says({ success: true, data: { units: ["PCS"] } });
  await fetchKvConfig("shared-d");
  const told = [];
  const seen = [];
  subscribeKvConfigSaveError("shared-d", (e) => told.push(e.message));
  subscribeKvConfig("shared-d", (v) => seen.push(v));
  patchKvConfig("shared-d", { units: ["ROLL"] });
  assert.ok(store.has("kv-config-pending:shared-d"), "a copy is kept while it is on its way");
  let calls = 0;
  answer = () => (calls++ === 0 ? says({ success: false }, 403)() : says({ success: true, data: { units: ["PCS"] } })());
  assert.equal(await flushKvConfig("shared-d"), false);
  await new Promise((done) => setImmediate(done));
  assert.equal(told.length, 1);
  assert.match(told[0], /^Not saved\. Your sign-in may not change these settings/);
  assert.equal(store.has("kv-config-pending:shared-d"), false, "it is not sent again on the next page load");
  assert.deepEqual(seen.at(-1), { units: ["PCS"] });
  assert.deepEqual(peekKvConfig("shared-d"), { units: ["PCS"] });
});

test("a save nobody answered keeps the change and says so once every try has failed", async (t) => {
  await fetchKvConfig("shared-e");
  const told = [];
  subscribeKvConfigSaveError("shared-e", (e) => told.push(e.message));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  patchKvConfig("shared-e", { units: ["ROLL"] });
  answer = () => Promise.reject(new TypeError("Failed to fetch"));
  assert.equal(await flushKvConfig("shared-e"), false);
  for (const wait of [1000, 2000, 4000]) {
    assert.equal(told.length, 0);
    t.mock.timers.tick(wait);
    await new Promise((done) => setImmediate(done));
  }
  assert.equal(told.length, 1);
  assert.match(told[0], /^Not saved yet\. The server did not answer\. Your change is kept/);
  assert.ok(store.has("kv-config-pending:shared-e"));
  assert.deepEqual(peekKvConfig("shared-e"), { units: ["ROLL"] });
});

const page = (path) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

test("the screens that save a whole setting read it with the reader that can fail", () => {
  for (const [path, key] of [
    ["pages/settings/index.tsx", "readKvConfig<"],
    ["pages/employees.tsx", 'readKvConfig<unknown>("public_holidays")'],
    ["pages/daily-report.tsx", "(DAILY_REPORT_CONFIG_KEY)"],
    ["pages/customers.tsx", "readKvConfig<Record<string, unknown>>(customerKey)"],
    ["pages/accounting/index.tsx", 'readKvConfig<{ pct?: number }>("gst_rate_pct")'],
    ["pages/accounting/index.tsx", 'readKvConfig<{ pv?: string }>("finance_print_footer")'],
  ]) assert.ok(page(path).includes(key), `${path} reads ${key}`);
  assert.match(SETTINGS_NOT_READ, /^Not saved\./);
});

test("a list of approvals that did not come is not shown as all done", () => {
  for (const path of ["pages/settings/AiConnectorApprovals.tsx", "pages/m/screens/AiApprovalsScreen.tsx"]) {
    const text = page(path);
    assert.match(text, /\{failed && /);
    for (const line of text.split("\n").filter((l) => /rows && .*length === 0/.test(l))) assert.match(line, /!(ev\.)?failed/, line.trim().slice(0, 80));
  }
});
