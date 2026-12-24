// BUG-2026-12-24-863: the phone's Search All fetched production-order list URLs that fail on prod.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
globalThis.__BUILD_ID__ = "test"; // cached-fetch, pulled in by the config, reads Vite's build id
const { ALL_SOURCE_URLS } = await import("../src/pages/m/config/modules.ts");

test("Search All reads production orders from the board only", () => {
  const production = ALL_SOURCE_URLS.filter((u) => u.startsWith("/api/production-orders"));
  assert.deepEqual(production, ["/api/production-orders/board"]);
});
