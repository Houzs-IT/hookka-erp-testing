// AI approvals: tick several, or Select all, then one Approve / Reject
// (owner 2026-12-19). Only the person's own waiting changes they may approve
// can be ticked; each goes to the server on its own, oldest first.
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

test("Approve all goes through the changes in the order they were asked for, not newest first", () => {
  const rows = [{ id: "upholstery", waitingSince: "2026-12-26T12:58:06Z" }, { id: "foam", waitingSince: "2026-12-26T12:58:00Z" }, { id: "webbing", waitingSince: "2026-12-26T12:57:48Z" }];
  assert.deepEqual(s.approveOrder(rows.map((r) => r.id), rows), ["webbing", "foam", "upholstery"]);
});

test("a change that waits for an earlier step is tried again once that step is saved", async () => {
  const done = new Set();
  const needs = { upholstery: "foam", foam: "webbing" };
  const asked = [];
  const run = async (id) => {
    asked.push(id);
    if (needs[id] && !done.has(needs[id])) return { id, ok: false, waits: true };
    done.add(id);
    return { id, ok: true };
  };
  const res = await s.runInOrder(["upholstery", "foam", "webbing"], run);
  assert.deepEqual(res.map((r) => [r.id, r.ok]), [["upholstery", true], ["foam", true], ["webbing", true]]);
  assert.deepEqual(asked, ["upholstery", "foam", "webbing", "upholstery", "foam", "upholstery"]);
});

test("it stops when a round saves nothing, and never repeats a refusal", async () => {
  const asked = [];
  const res = await s.runInOrder(["a", "b", "c"], async (id) => {
    asked.push(id);
    return id === "a" ? { id, ok: false, waits: true } : id === "b" ? { id, ok: false } : { id, ok: true };
  });
  assert.deepEqual(asked, ["a", "b", "c", "a"]);
  assert.deepEqual(res.map((r) => r.ok), [false, false, true]);
});

test("desktop and phone pages wire Select all and per-row ticks; the hook sends one at a time", () => {
  const desk = readFileSync(new URL("../src/pages/settings/AiConnectorApprovals.tsx", import.meta.url), "utf8");
  assert.match(desk, /<PickAllLine pick=\{pick\}/);
  assert.match(desk, /selectableIds\(modWaiting\)/);
  assert.match(readFileSync(new URL("../src/pages/settings/AiPickParts.tsx", import.meta.url), "utf8"), /Select all\{what\} \(\{pick\.shown\.length\}\)/);
  assert.match(desk, /Approve selected \(\$\{targetCount\}\)/);
  assert.match(desk, /aria-label=\{`Select: \$\{r\.title\}`\}/);
  const phone = readFileSync(new URL("../src/pages/m/screens/AiApprovalsScreen.tsx", import.meta.url), "utf8");
  assert.match(readFileSync(new URL("../src/pages/m/components/PhonePick.tsx", import.meta.url), "utf8"), /Select all \(\{pick\.shown\.length\}\)/);
  assert.match(phone, /selectableIds\(ownWaiting\)/);
  const hook = readFileSync(new URL("../src/pages/settings/useAiApprovals.ts", import.meta.url), "utf8");
  assert.match(hook, /runInOrder\(ordered/);
  assert.match(hook, /ids: \[id\]/);
});
