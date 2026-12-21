// AI approvals: tick several, or Select all, then one Approve / Reject
// (owner 2026-12-19). Only the person's own waiting changes they may approve
// can be ticked; more than 50 go to the server in batches of 50.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const s = await import("../src/lib/ai-approval-select.ts");
const rows = [
  { id: "a", state: "waiting" },
  { id: "b", state: "waiting", forOwner: { id: "zz-violet", name: "ZZTEST Violet" } },
  { id: "c", state: "waiting", blocked: "sales-orders:approve" },
  { id: "d", state: "approved" },
  { id: "e", state: "waiting" },
];

test("only own, approvable, waiting rows can be ticked", () => {
  assert.deepEqual(s.selectableIds(rows), ["a", "e"]);
});

test("tick one, untick it", () => {
  const one = s.toggleOne(new Set(), "a");
  assert.deepEqual([...one], ["a"]);
  assert.deepEqual([...s.toggleOne(one, "a")], []);
});

test("Select all ticks every selectable row; pressed again it clears", () => {
  const all = s.toggleAll(new Set(["a"]), ["a", "e"]);
  assert.deepEqual([...all].sort(), ["a", "e"]);
  assert.deepEqual([...s.toggleAll(all, ["a", "e"])], []);
  assert.equal(s.selectAllState(new Set(), ["a", "e"]), "none");
  assert.equal(s.selectAllState(new Set(["a"]), ["a", "e"]), "some");
  assert.equal(s.selectAllState(new Set(["a", "e"]), ["a", "e"]), "all");
});

test("a ticked row that was approved or expired drops out of the selection", () => {
  const sel = new Set(["a", "e"]);
  assert.deepEqual([...s.pruneSelection(sel, ["e"])], ["e"]);
  assert.equal(s.pruneSelection(sel, ["a", "e"]), sel, "unchanged selection keeps its identity");
});

test("more than 50 ids go out in batches of 50, in order", () => {
  const ids = Array.from({ length: 120 }, (_, i) => `id${i}`);
  const b = s.batches(ids);
  assert.deepEqual(b.map((x) => x.length), [50, 50, 20]);
  assert.deepEqual(b.flat(), ids);
});

test("desktop and phone pages wire Select all and per-row ticks; the hook batches", () => {
  const desk = readFileSync(new URL("../src/pages/settings/AiConnectorApprovals.tsx", import.meta.url), "utf8");
  assert.match(desk, /Select all \(\{selectable\.length\}\)/);
  assert.match(desk, /Approve selected \(\$\{targetCount\}\)/);
  assert.match(desk, /aria-label=\{`Select: \$\{r\.title\}`\}/);
  const phone = readFileSync(new URL("../src/pages/m/screens/AiApprovalsScreen.tsx", import.meta.url), "utf8");
  assert.match(phone, /Select all \(\{selectable\.length\}\)/);
  assert.match(phone, /selectableIds\(ownWaiting\)/);
  const hook = readFileSync(new URL("../src/pages/settings/useAiApprovals.ts", import.meta.url), "utf8");
  assert.match(hook, /for \(const part of batches\(ids, 1\)\)/);
});
