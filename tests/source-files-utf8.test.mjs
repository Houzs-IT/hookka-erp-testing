// A file saved in another encoding passes tsc and the tests, then stops the
// deploy build ("stream did not contain valid UTF-8", staging 2026-12-24).
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

test("every source file is valid UTF-8", () => {
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const bad = [];
  for (const e of readdirSync("src", { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || !/\.(tsx?|css|json|html)$/.test(e.name)) continue;
    const path = `${e.parentPath}/${e.name}`;
    try { utf8.decode(readFileSync(path)); } catch { bad.push(path); }
  }
  assert.deepEqual(bad, []);
});
