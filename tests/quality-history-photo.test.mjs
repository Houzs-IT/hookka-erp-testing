// Inspection History photos are base64 text, which a browser does not open from
// a link in a new tab; they open in the page. BUG-2026-12-25-957.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("a history photo opens in the page", () => {
  const src = readFileSync("src/pages/quality.tsx", "utf8");
  const tab = src.slice(src.indexOf("function HistoryTab()"), src.indexOf("function TemplatesTab()"));
  assert.doesNotMatch(tab, /target="_blank"/);
  assert.match(tab, /setPhoto\(/);
  assert.match(tab, /role="dialog"/);
});
