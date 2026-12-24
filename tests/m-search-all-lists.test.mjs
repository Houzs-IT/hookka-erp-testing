// BUG-2026-12-24-894: Search All said "No matches" for an order it had downloaded. The lists
// overflow localStorage (~5 MB), the fallback memory cache keeps 9, and the search read it back.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
globalThis.__BUILD_ID__ = "test";
// A browser whose storage is already full. (BroadcastChannel off: it would keep node running.)
globalThis.BroadcastChannel = undefined;
globalThis.window = {
  localStorage: {
    length: 0,
    key: () => null,
    getItem: (k) =>
      k.endsWith("/api/customers") ? JSON.stringify({ fetchedAt: 1, data: { success: true, data: [] } }) : null,
    removeItem: () => {},
    setItem: () => {
      throw new Error("QuotaExceededError");
    },
  },
};
const board = { success: true, data: [{ id: "po-1", poNo: "SV-2612-041-01" }] };
globalThis.fetch = async (url) => {
  if (url === "/api/suppliers") return Response.json({ error: "Forbidden" }, { status: 403 });
  if (url === "/api/customers") return Response.json({ error: "boom" }, { status: 500 });
  if (url === "/api/drivers") return Response.json({ success: false });
  return Response.json(url === "/api/production-orders/board" ? board : { success: true, data: [] });
};

const { MODULE_CONFIGS } = await import("../src/pages/m/config/modules.ts");
const { SEARCH_URLS, loadSearchLists, searchAll, searchModule } = await import(
  "../src/pages/m/lib/search-all.ts"
);

const failed = new Set();
async function loadAll() {
  const lists = new Map();
  await new Promise((done) =>
    loadSearchLists((url, data, ok) => {
      if (!ok) failed.add(url);
      lists.set(url, data);
      if (lists.size === SEARCH_URLS.length) done();
    }),
  );
  return lists;
}

test("an order stays findable after every list has loaded into a full browser", async () => {
  // Board first, so 9+ later lists push it out of the memory cache.
  SEARCH_URLS.sort((a, b) => Number(b.endsWith("/board")) - Number(a.endsWith("/board")));
  const groups = searchAll("2612-041-01", await loadAll());
  assert.ok(groups.some((g) => g.results.some((h) => h.vm.code.includes("2612-041-01"))));
});

test("a list the role cannot read is empty, a broken answer is a failed load", async () => {
  const lists = await loadAll();
  assert.deepEqual(lists.get("/api/suppliers"), []);
  assert.equal(lists.get("/api/drivers"), null);
  // /api/customers answers 500 but has a saved copy: still searched, still a failed load.
  assert.deepEqual(lists.get("/api/customers"), { success: true, data: [] });
  assert.deepEqual([...failed].sort(), ["/api/customers", "/api/drivers"]);
});

test("Search All does not download a list it cannot search", () => {
  assert.ok(!SEARCH_URLS.includes("/api/dashboard/prototype"));
});

test("completed consignment orders stay searchable through the revenue report", () => {
  assert.ok(SEARCH_URLS.some((u) => u.includes("/production-revenue")));
});

test("every searched source has a text column to match on", () => {
  for (const s of MODULE_CONFIGS.flatMap((c) => c.sources))
    if (SEARCH_URLS.includes(s.url) && s.columns.length > 0)
      assert.ok(s.columns.some((c) => c.type === "text"), s.url);
});

test("only matching rows are turned into result cards", () => {
  let built = 0;
  const cfg = {
    slug: "x",
    title: "X",
    sources: [
      {
        url: "/api/x",
        select: (r) => r,
        columns: [{ type: "text", value: (r) => r.name }],
        toVM: (r) => (built++, { id: r.name, code: r.name, title: r.name }),
      },
    ],
  };
  const rows = [{ name: "aaa" }, { name: "bbb" }, { name: "abc" }];
  assert.equal(searchModule(cfg, "bbb", new Map([["/api/x", rows]])).length, 1);
  assert.equal(built, 1);
});
