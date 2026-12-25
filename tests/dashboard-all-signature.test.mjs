// The period=all dashboard copy is signed before the figures are computed, so a
// save during the compute makes the copy old instead of fresh (BUG-2026-12-25-965).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync("src/api/routes/dashboard-overview.ts", "utf8").replace(/\r\n/g, "\n");

test("the signature is read before the compute and the copy written after it", () => {
  const start = src.indexOf("if (!useFeedSnapshot) {");
  assert.ok(start > 0, "the live branch exists");
  const block = src.slice(start, src.indexOf("return live;", start));
  const sign = block.indexOf("getDashboardSignature(");
  const compute = block.indexOf("computeLive()");
  const write = block.indexOf("writeSnapshot(");
  assert.ok(sign >= 0 && compute > sign && write > compute, `order: ${sign}, ${compute}, ${write}`);
});

test("no other place writes the copy", () => {
  assert.equal(src.split("writeSnapshot(").length - 1, 1);
});
