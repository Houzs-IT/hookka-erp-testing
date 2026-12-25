// The production sheet never loses a typed value: the order of events between
// typing, saving, a refusal, a dead line and a list that arrives in between.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createSheetEdits } from "../src/pages/production/sheet-edits.ts";

const edit = (patch, before) => ({
  poId: "po1", jcId: "jc1", patch, before: [before], deptCode: "FAB_CUT", deptName: "Fab Cut", stagedAt: 1,
});
const server = (over = {}) => ({ id: "jc1", pic1Id: "", pic2Id: "", completedDate: null, status: "WAITING", ...over });

test("two quick edits on one card: the first answer leaves the second value alone", () => {
  const e = createSheetEdits();
  e.stage(edit({ pic1Id: "w1" }, { pic1Id: "" }));
  const [first] = e.take();
  e.stage(edit({ pic2Id: "w2" }, { pic2Id: "" }));
  e.saved(first);
  const row = e.onFreshRow(server({ pic1Id: "w1", status: "IN_PROGRESS" }), server({ pic1Id: "w1", pic2Id: "w2" }), 1);
  assert.deepEqual([row.pic1Id, row.pic2Id, row.status], ["w1", "w2", "IN_PROGRESS"], "both values and the server's own change");
  assert.equal(e.take().length, 1);
  assert.equal(e.onFreshRow(server({ pic1Id: "w1" }), undefined, 1).pic2Id, "w2", "also while the second is on its way");
});

test("one save per card at a time", () => {
  const e = createSheetEdits();
  e.stage(edit({ completedDate: "2026-01-01" }, { completedDate: null }));
  const [first] = e.take();
  e.stage(edit({ completedDate: "2026-01-02" }, { completedDate: "2026-01-01" }));
  e.stage({ ...edit({ pic1Id: "w9" }, { pic1Id: "" }), jcId: "jc2" });
  assert.deepEqual(e.take().map((d) => d.jcId), ["jc2"], "the other card goes, this one waits");
  assert.equal(e.unsent(), 1);
  e.saved(first);
  assert.deepEqual(e.take().map((d) => d.patch.completedDate), ["2026-01-02"]);
});

test("the first save gets no answer while a second edit waits: both are sent, the newer value wins", () => {
  const e = createSheetEdits();
  e.stage(edit({ completedDate: "2026-01-01", pic1Id: "w1" }, { completedDate: null, pic1Id: "" }));
  const [first] = e.take();
  e.stage(edit({ pic1Id: "w2", pic2Id: "w3" }, { pic1Id: "w1", pic2Id: "" }));
  e.keep(first);
  const [both] = e.take();
  assert.deepEqual(both.patch, { completedDate: "2026-01-01", pic1Id: "w2", pic2Id: "w3" });
  assert.deepEqual(e.refused(both), { completedDate: null, pic1Id: "", pic2Id: "" }, "a refusal puts every field back");
});

test("a refused save puts back only its own field", () => {
  const e = createSheetEdits();
  e.stage(edit({ completedDate: "2026-01-01", pic1Id: "w1" }, { completedDate: null, pic1Id: "" }));
  const [first] = e.take();
  e.stage(edit({ pic1Id: "w2", pic2Id: "w3" }, { pic1Id: "w1", pic2Id: "" }));
  assert.deepEqual(e.refused(first), { completedDate: null });
  const [second] = e.take();
  assert.deepEqual(second.patch, { pic1Id: "w2", pic2Id: "w3" });
  assert.deepEqual(e.refused(second), { pic1Id: "", pic2Id: "" }, "not the refused w1");
});

test("the value before the edit may be filled in after staging", () => {
  const e = createSheetEdits();
  const a = {}, b = {};
  e.stage(edit({ pic1Id: "w1" }, a));
  e.stage(edit({ pic2Id: "w2" }, b));
  a.pic1Id = "old1"; b.pic2Id = "old2";
  assert.deepEqual(e.refused(e.take()[0]), { pic1Id: "old1", pic2Id: "old2" });
});

test("a row read before the last save landed does not replace the card", () => {
  const e = createSheetEdits();
  e.stage(edit({ pic1Id: "w1" }, { pic1Id: "" }));
  e.saved(e.take()[0]);
  const atRead = e.saves("jc1");
  e.stage(edit({ pic2Id: "w2" }, { pic2Id: "" }));
  e.saved(e.take()[0]);
  const local = server({ pic1Id: "w1", pic2Id: "w2" });
  assert.equal(e.onFreshRow(server({ pic1Id: "w1" }), local, atRead), local);
  const later = server({ pic1Id: "w1", pic2Id: "w2", status: "COMPLETED" });
  assert.equal(e.onFreshRow(later, local, e.saves("jc1")), later);
});

test("leaving the page asks while anything is typed or still being sent", () => {
  const e = createSheetEdits();
  assert.equal(e.busy(), false);
  e.stage(edit({ pic1Id: "w1" }, { pic1Id: "" }));
  assert.equal(e.busy(), true);
  const [first] = e.take();
  assert.equal(e.busy(), true, "during the send");
  e.saved(first);
  const a = e.sendDirect("jc1", { rackingNumber: "R1" });
  const b = e.sendDirect("jc1", { rackingNumber: "R2" });
  assert.equal(e.onFreshRow(server(), server(), 1).rackingNumber, "R2");
  a(true);
  assert.equal(e.busy(), true, "the second rack save still runs");
  b(false);
  assert.equal(e.busy(), false);
  assert.equal(e.saves("jc1"), 2);
});

test("the sheet uses it for the leave warning, the polls, the read-back and the rack list", () => {
  const src = readFileSync("src/pages/production/index.tsx", "utf8");
  const leave = src.slice(src.indexOf("const onBeforeUnload"), src.indexOf('addEventListener("beforeunload"'));
  assert.match(leave, /if \(!editsRef\.current\.busy\(\)\) return;/);
  assert.match(src, /return edits\.onFreshRow\(/);
  const rack = src.slice(src.indexOf("const patchRack = useCallback"), src.indexOf("const deptFractions"));
  assert.match(rack, /sendDirect\(jobCardId, \{ rackingNumber: rack \}\)/);
  assert.match(rack, /finally|saveEnded\(/);
  assert.doesNotMatch(src, /draftsRef|pendingJcPatchesRef/);
});
