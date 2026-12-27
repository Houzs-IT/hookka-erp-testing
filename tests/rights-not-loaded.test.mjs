// Reading a person's rights can fail (a dropped connection). Not knowing is not
// "You don't have access": the page waits, says so, and asks again by itself.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

globalThis.BroadcastChannel = undefined;
const noop = () => {};
const doc = { nodeType: 9, addEventListener: noop, removeEventListener: noop, activeElement: null, body: {} };
globalThis.document = doc;
globalThis.window = {
  HTMLIFrameElement: class {}, document: doc, addEventListener: noop, removeEventListener: noop,
  localStorage: { length: 0, getItem: () => null, setItem: noop, removeItem: noop, key: () => null },
};
const container = {
  nodeType: 1, tagName: "DIV", nodeName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml",
  ownerDocument: doc, addEventListener: noop, removeEventListener: noop,
};
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { usePermissions } = await import("../src/lib/use-permission.ts");

test("rights that could not be read are unknown, not refused, and are asked for again", async (t) => {
  let up = false;
  let asked = 0;
  globalThis.fetch = async () => {
    asked++;
    if (!up) return { ok: false, status: 500, text: async () => "", headers: new Headers() };
    return { ok: true, status: 200, text: async () => '{"success":true,"permissions":["invoices:*"]}', headers: new Headers() };
  };
  let now;
  function Page() {
    const p = usePermissions();
    React.useEffect(() => { now = { loading: p.loading, failed: p.failed, may: p.hasPermission("invoices", "read") }; });
    return null;
  }
  const until = async (ok) => { for (let i = 0; i < 900 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); };
  const root = createRoot(container);
  t.after(() => root.unmount());
  root.render(React.createElement(Page));
  await until(() => now?.failed);
  assert.deepEqual(now, { loading: true, failed: true, may: false });
  up = true;
  await until(() => now?.may);
  assert.deepEqual(now, { loading: false, failed: false, may: true });
  assert.ok(asked >= 2);
});

test("both gates show the waiting page while the rights are unknown", () => {
  for (const f of ["src/components/auth/RequirePermission.tsx", "src/pages/m/components/RouteGuard.tsx"]) {
    assert.match(readFileSync(f, "utf8"), /failed \? <AccessNotLoaded \/>|if \(failed\) return <AccessNotLoaded \/>/, f);
  }
});
