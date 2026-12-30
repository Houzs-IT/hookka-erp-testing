// A page whose data did not come must not look like a page with nothing in it: every read that gets no answer or a
// server fault is noted at the one entry all requests go through, and both page shells show one line for it.
import { beforeEach, test, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

let answer = () => new Response("{}", { status: 200 });
globalThis.window = {
  location: { origin: "https://erp.example", href: "https://erp.example/sales", pathname: "/sales", search: "" },
  fetch: (_url, init) => answer(init),
  addEventListener() {},
  dispatchEvent() {},
};
globalThis.document ??= { cookie: "" };
await import("../src/lib/api-client.ts");
const { clearLoadFailures, hasLoadFailures, subscribeLoadFailures } = await import("../src/lib/load-failures.ts");

const status = (s) => () => Promise.resolve(new Response("", { status: s }));
const ask = async (url, init) => window.fetch(url, init).catch(() => null);

beforeEach(() => {
  window.location.pathname = "/sales";
  clearLoadFailures();
  answer = status(200);
});

test("a server fault, a server that is too busy and no answer at all are each something missing", async () => {
  for (const reply of [status(500), status(503), status(429), () => Promise.reject(new TypeError("Failed to fetch"))]) {
    clearLoadFailures();
    answer = reply;
    await ask("/api/sales-orders?page=1");
    assert.equal(hasLoadFailures(), true);
  }
});

test("a read cut off after half a minute is something missing", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    answer = (init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
    const asked = ask("/api/sales-orders");
    mock.timers.tick(31_000);
    await asked;
  } finally {
    mock.timers.reset();
  }
  assert.equal(hasLoadFailures(), true);
});

test("a refusal, a save and a request the page stopped itself are not", async () => {
  for (const s of [400, 401, 403, 404, 409]) {
    answer = status(s);
    if (s === 401) window.location.pathname = "/login";
    await ask("/api/sales-orders");
    window.location.pathname = "/sales";
  }
  answer = status(500);
  await ask("/api/sales-orders", { method: "POST" });
  const stop = new AbortController();
  answer = (init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new DOMException("stopped", "AbortError"))));
  const asked = ask("/api/sales-orders", { signal: stop.signal });
  stop.abort();
  await asked;
  assert.equal(hasLoadFailures(), false);
});

test("the badges and the bell the page shell asks for all day do not count", async () => {
  answer = status(500);
  for (const p of ["/api/notifications?limit=10", "/api/presence?page=x", "/api/mcp-admin/me/approvals/count", "/api/it-support/unread-count", "/api/shell/badges?only=mail"]) await ask(p);
  assert.equal(hasLoadFailures(), false);
  await ask("/api/it-support/tickets");
  assert.equal(hasLoadFailures(), true);
});

test("the line goes when the same list is asked for again and comes, and not when an older answer arrives late", async () => {
  let late;
  answer = () => new Promise((resolve) => { late = () => resolve(new Response("{}", { status: 200 })); });
  const slow = ask("/api/sales-orders?page=2");
  await new Promise((r) => setImmediate(r));
  answer = status(500);
  await ask("/api/sales-orders?page=1");
  late();
  await slow;
  assert.equal(hasLoadFailures(), true);
  answer = status(200);
  await new Promise((r) => setTimeout(r, 2));
  await ask("/api/sales-orders?page=1");
  assert.equal(hasLoadFailures(), false);
});

test("an answer for a page somebody has already left says nothing about the page they are on", async () => {
  answer = async () => { window.location.pathname = "/invoices"; return new Response("", { status: 500 }); };
  await ask("/api/sales-orders");
  assert.equal(hasLoadFailures(), false);
});

test("the screen is told once when something goes missing and once when it is back", async () => {
  let told = 0;
  const stop = subscribeLoadFailures(() => void told++);
  answer = status(500);
  await ask("/api/a");
  await ask("/api/a");
  clearLoadFailures();
  clearLoadFailures();
  stop();
  assert.equal(told, 2);
});

test("both page shells show the line", () => {
  for (const shell of ["src/layouts/DashboardLayout.tsx", "src/pages/m/MobileLayout.tsx"]) {
    assert.match(readFileSync(new URL(`../${shell}`, import.meta.url), "utf8"), /<LoadNotice \/>/);
  }
});

// The worker portal has its own frame: it shows the same line, in the worker's language, and both phone
// frames let a page's own alert stand alone.
test("the worker frame shows the line too, and a page's own alert stands alone", () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  assert.match(read("src/layouts/WorkerLayout.tsx"), /<LoadNotice message=\{t\("load\.missing"\)\}/);
  for (const shell of ["src/layouts/WorkerLayout.tsx", "src/pages/m/MobileLayout.tsx"]) assert.match(read(shell), /data-load-frame/);
  assert.match(read("src/components/layout/load-notice.tsx"), /\[\[data-load-frame\]:has\(\[role=alert\]:not\(\[data-load-notice\]\)\)_&\]:hidden/);
});

// A form that could not be read is empty: saving it would write the empty form over the real settings.
test("document numbering offers no Save until the saved prefixes are read", () => {
  const src = readFileSync(new URL("../src/pages/accounting/index.tsx", import.meta.url), "utf8");
  const card = src.slice(src.indexOf("function DocNumberingCard("), src.indexOf("function GstRateCard("));
  assert.match(card, /\.then\(\(j\) => \{ apply\(j\?\.data\); setFailed\(false\); setLoaded\(true\); \}\)/);
  assert.match(card, /if \(failed\) return .*<LoadFailed what="The document numbering"/);
  assert.match(card, /disabled=\{saving \|\| !loaded/);
});
