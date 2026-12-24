// BUG-2026-12-24-900: a long JSON refusal was cut at 300 characters, so the
// "Take off and save" question never opened.
import test from "node:test";
import assert from "node:assert/strict";
import { refusalBody } from "../src/lib/verified-save.ts";

test("a long JSON refusal stays readable", () => {
  const held = [{ id: "wo-1", orderNo: "PRD-1", jobCardIds: Array.from({ length: 60 }, (_, i) => `jc-${i}-abcdef`) }];
  const text = JSON.stringify({ success: false, code: "ON_PRODUCTION_ORDER", held });
  assert.ok(text.length > 300);
  assert.deepEqual(JSON.parse(refusalBody(text)).held, held);
});

test("an error page is still cut short", () => {
  assert.equal(refusalBody("<html>" + "x".repeat(5000)).length, 300);
});
