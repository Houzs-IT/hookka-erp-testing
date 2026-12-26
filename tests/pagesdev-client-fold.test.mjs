// The bare pages.dev host folds onto erp.hookka.com IN THE PAGE ITSELF:
// Pages serves static HTML without running the Functions middleware, so the
// worker-side fold (which spares /api/* for the crons) never sees page
// loads. Verified live 2026-12-26: curl pages.dev/worker/login answered 200
// with no redirect while the middleware was deployed.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("index.html folds the bare pages.dev host before the app boots", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const i = html.indexOf("location.hostname === 'hookka-erp-testing.pages.dev'");
  assert.ok(i > 0, "client fold exists");
  assert.ok(html.indexOf("location.replace('https://erp.hookka.com'") > i, "folds to the custom domain");
  assert.ok(i < html.indexOf('id="root"'), "runs before the app shell");
});
