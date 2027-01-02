// ---------------------------------------------------------------------------
// missing-asset-404.test.mjs: a build file that does not exist must 404 and never be
// kept, and a build file that exists must not depend on the Functions.
//
// 2 Aug 2026: a missing file got the app shell, 200, to be kept for a year.
// 3 Jan 2027: the Function that prevented that made every build file wait for the
// Functions of a new release. Cloudflare has those about a minute later than the
// files, and answers "Deployment Not Found" meanwhile (BUG-2027-01-03-010153).
// Now Pages does both by itself: the nearest 404.html, always with no-store.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";

test("no build file goes through the Functions", () => {
  // Cloudflare's tool makes the list of addresses from these folders by itself.
  const files = readdirSync("functions", { recursive: true }).map(String).filter((f) => /\.[jt]sx?$/.test(f)).map((f) => f.replaceAll("\\", "/"));
  assert.ok(files.includes("api/[[route]].ts"));
  assert.deepEqual(files.filter((f) => !/^(api|\.well-known)\//.test(f)), []);
  assert.ok(!existsSync("public/_routes.json"), "a list by hand could forget one");
});

test("a missing build file gets a 404 page of its own, every other address the app", () => {
  assert.ok(existsSync("public/assets/404.html"));
  assert.doesNotMatch(readFileSync("public/assets/404.html", "utf8"), /<script|\/assets\//);
  assert.ok(!existsSync("public/404.html"), "it would replace the app on every deep link");
  assert.deepEqual(readdirSync("public/assets"), ["404.html"], "the year of caching below is for fingerprinted names only");
});

test("real build files keep immutable: they are content-hashed", () => {
  const headers = readFileSync("public/_headers", "utf8");
  assert.match(headers, /^\/assets\/\*\n(?: {2}! .*\n)+ {2}Cache-Control: public, max-age=31536000, immutable$/m);
});
