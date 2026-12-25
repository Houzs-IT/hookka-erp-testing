// A full browser storage must not stop a setting from saving or a sign-out from clearing, and one
// account must never be handed the previous account's lists. Also the small faults of the same walk.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const QUOTA = 5_000_000; // characters, both keys and values counted as Chrome does, near enough
function fakeStorage() {
  const map = new Map();
  const used = () => [...map].reduce((s, [k, v]) => s + k.length + v.length, 0);
  return {
    map,
    used,
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => map.get(k) ?? null,
    removeItem: (k) => void map.delete(k),
    setItem: (k, v) => {
      const old = map.has(k) ? k.length + map.get(k).length : 0;
      if (used() - old + k.length + String(v).length > QUOTA) throw new DOMException("full", "QuotaExceededError");
      map.set(k, String(v));
    },
  };
}

globalThis.__BUILD_ID__ = "test-build";
globalThis.BroadcastChannel = undefined;
const noop = () => {};
const doc = { nodeType: 9, addEventListener: noop, removeEventListener: noop, activeElement: null, body: {} };
const local = fakeStorage();
globalThis.localStorage = local;
globalThis.sessionStorage = fakeStorage();
globalThis.document = doc;
globalThis.window = {
  HTMLIFrameElement: class {}, document: doc, addEventListener: noop, removeEventListener: noop,
  localStorage: local, sessionStorage: globalThis.sessionStorage,
};
const container = {
  nodeType: 1, tagName: "DIV", nodeName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml",
  ownerDocument: doc, addEventListener: noop, removeEventListener: noop,
};
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { useCachedJson, peekCache } = await import("../src/lib/cached-fetch.ts");
const { saveLocal } = await import("../src/lib/local-store.ts");
const { setAuth, clearAuth } = await import("../src/lib/auth.ts");
const { formatDate } = await import("../src/lib/utils.ts");

async function load(url, body) {
  const text = JSON.stringify(body);
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => text, json: async () => JSON.parse(text) });
  let out = null;
  function Page() {
    out = useCachedJson(url);
    return null;
  }
  const root = createRoot(container);
  root.render(React.createElement(Page));
  for (let i = 0; i < 100 && (!out || out.loading || out.isFetching()); i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 10));
  root.unmount();
  return out;
}
const lists = () => [...local.map.keys()].filter((k) => k.startsWith("hookka-cache:"));
const listChars = () => lists().reduce((s, k) => s + local.map.get(k).length, 0);

test("ten big lists leave room for a 20 KB setting", async () => {
  for (let i = 0; i < 10; i++) await load(`/api/big?${i}`, { success: true, data: "x".repeat(900_000) });
  for (let i = 0; i < 10; i++) await load(`/api/mid?${i}`, { success: true, data: "y".repeat(400_000) });
  assert.ok(listChars() <= 2_500_000, `saved lists take ${listChars()}`);
  assert.ok(lists().some((k) => k.endsWith("/api/mid?9")), "the newest list is kept");
  assert.ok(!lists().some((k) => k.endsWith("/api/mid?0")), "the oldest one made room");
  assert.equal(saveLocal("datagrid-cols-x", "z".repeat(20_000)), true);
});

test("a setting still saves when something else filled the storage", () => {
  local.setItem("hookka-cache:test-build:/api/other-tab", "q".repeat(QUOTA - local.used() - 100));
  assert.equal(saveLocal("datagrid-cols-y", "z".repeat(20_000)), true);
  assert.equal(lists().length, 0);
});

test("sign-out with a full storage removes the user and every list", async () => {
  local.map.clear();
  setAuth({ user: { id: "a", email: "a@example.com", role: "SALES", displayName: "A" }, rememberMe: true });
  await load("/api/mine", { success: true, data: "only A may see this" });
  local.setItem("datagrid-cols-a", "c".repeat(100));
  local.setItem("filler", "f".repeat(QUOTA - local.used() - "filler".length));
  clearAuth();
  assert.equal(local.getItem("hookka_auth"), null);
  assert.equal(lists().length, 0);
  setAuth({ user: { id: "b", email: "b@example.com", role: "SALES", displayName: "B" } });
  assert.equal(peekCache("/api/mine"), null);
});

test("the copy in memory goes with the sign-out too", async () => {
  local.map.clear();
  await load("/api/huge", { success: true, data: "h".repeat(900_000) });
  assert.ok(peekCache("/api/huge"));
  clearAuth();
  assert.equal(peekCache("/api/huge"), null);
});

test("a first answer of success:false shows the server's reason and is not saved", async () => {
  const out = await load("/api/refused", { success: false, error: "Report range is invalid" });
  assert.equal(out.error, "Report range is invalid");
  assert.equal(peekCache("/api/refused"), null);
});

test("an empty or unreadable date reads -", () => {
  for (const bad of ["", "not a date", null, undefined]) assert.equal(formatDate(bad), "-");
});

test("source: one question at a time, one toast per message, reason shown on a disabled button", () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  assert.match(read("src/components/ui/confirm-dialog.tsx"), /if \(resolver\.current\) return Promise\.resolve\(false\);/);
  assert.match(read("src/components/ui/toast.tsx"), /t\.variant === variant && t\.message === message/);
  assert.match(read("src/components/ui/button.tsx"), /disabled:pointer-events-auto/);
  assert.match(read("src/lib/api-client.ts"), /controller\.abort\(new DOMException\(noAnswerWords\(method, true\), "AbortError"\)\)/);
  assert.match(read("src/dashboard-routes.tsx"), /path="\*" element=\{<PageNotFound \/>\}/);
  assert.match(read("src/pages/mail-center/index.tsx"), /"Unnamed mailbox"/);
});

test("the user screen saves with a verb the server has", () => {
  const page = readFileSync(new URL("../src/pages/settings/Users.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(page, /\/api\/users\/\$\{[^`]*`,\s*\{\s*method: "PATCH"/);
});
