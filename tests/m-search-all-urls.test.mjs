// BUG-2026-12-24-863: the phone's Search All fetched production-order list URLs that fail on prod.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
globalThis.__BUILD_ID__ = "test"; // cached-fetch, pulled in by the config, reads Vite's build id
const { MODULE_CONFIGS } = await import("../src/pages/m/config/modules.ts");
const { SEARCH_URLS } = await import("../src/pages/m/lib/search-all.ts");

test("a board row's customerReference is its Ref", () => {
  const source = MODULE_CONFIGS.find((c) => c.slug === "production").sources[0];
  const row = { customerReference: "REF-9" };
  assert.equal(source.columns.find((c) => c.key === "reference").value(row), "REF-9");
  assert.equal(source.toVM(row).metas.find((m) => m.label === "Ref").value, "REF-9");
});

test("Search All reads production orders from the board only", () => {
  const production = SEARCH_URLS.filter((u) => u.startsWith("/api/production-orders"));
  assert.deepEqual(production, ["/api/production-orders/board"]);
});
