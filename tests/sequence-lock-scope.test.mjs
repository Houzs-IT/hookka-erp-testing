// ---------------------------------------------------------------------------
// sequence-lock-scope.test.mjs — owner 2026-12-15.
//
// 「我已经弄好 fabric cutting、sewing 和 wood cutting 了，这三个部门要 100% 跟着
//   流程」+「只有主管和办公室可以解锁」(option 1: Super Admin, Admin, Office,
//   Production; workers and operator leaders may not).
//
// The BOM rule itself is covered in sequence-lock.test.mjs; this pins only the
// two choices layered on top of it: which upstream departments hold a step back,
// and who may release it.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  enforcedSequenceBlockers,
  SEQUENCE_LOCK_ENFORCED_UPSTREAM,
  SEQUENCE_UNLOCK_ROLES,
} from "../src/api/lib/sequence-lock-scope.ts";

const card = (id, departmentCode, sequence, status, branchKey = "", wipKey = "SOFA") => ({
  id,
  departmentCode,
  sequence,
  status,
  branchKey,
  wipKey,
});
const depts = (blockers) => blockers.map((b) => b.departmentCode).sort();

test("exactly the three cleaned departments are enforced", () => {
  assert.deepEqual([...SEQUENCE_LOCK_ENFORCED_UPSTREAM].sort(), ["FAB_CUT", "FAB_SEW", "WOOD_CUT"]);
});

test("Fabric Sewing waits for Fabric Cutting", () => {
  const cards = [card("c", "FAB_CUT", 0, "WAITING", "F"), card("s", "FAB_SEW", 1, "WAITING", "F")];
  assert.deepEqual(depts(enforcedSequenceBlockers(cards[1], cards)), ["FAB_CUT"]);
  cards[0].status = "COMPLETED";
  assert.equal(enforcedSequenceBlockers(cards[1], cards).length, 0);
});

test("the step after Fabric Sewing waits for Fabric Sewing", () => {
  const cards = [
    card("c", "FAB_CUT", 0, "COMPLETED", "F"),
    card("s", "FAB_SEW", 1, "IN_PROGRESS", "F"),
    card("f", "FOAM", 2, "WAITING", "F"),
  ];
  assert.deepEqual(depts(enforcedSequenceBlockers(cards[2], cards)), ["FAB_SEW"]);
});

test("Framing waits for Wood Cutting", () => {
  const cards = [card("w", "WOOD_CUT", 0, "WAITING", "W"), card("fr", "FRAMING", 1, "WAITING", "W")];
  assert.deepEqual(depts(enforcedSequenceBlockers(cards[1], cards)), ["WOOD_CUT"]);
});

test("a step waiting only on a department not cleaned yet is NOT held", () => {
  // Upholstery converges the fabric branch (terminal FAB_SEW, done) and the
  // frame branch (terminal WEBBING, open). Webbing is not enforced yet.
  const cards = [
    card("s", "FAB_SEW", 1, "COMPLETED", "F"),
    card("w", "WOOD_CUT", 0, "COMPLETED", "W"),
    card("wb", "WEBBING", 2, "WAITING", "W"),
    card("u", "UPHOLSTERY", 3, "WAITING", ""),
  ];
  assert.equal(enforcedSequenceBlockers(cards[3], cards).length, 0);
});

test("a convergence step is held when an enforced branch terminal is open", () => {
  const cards = [
    card("s", "FAB_SEW", 1, "WAITING", "F"),
    card("wb", "WEBBING", 2, "WAITING", "W"),
    card("u", "UPHOLSTERY", 3, "WAITING", ""),
  ];
  assert.deepEqual(depts(enforcedSequenceBlockers(cards[2], cards)), ["FAB_SEW"]);
});

test("Wood Cutting never waits for the fabric line", () => {
  const cards = [card("c", "FAB_CUT", 0, "WAITING", "F"), card("w", "WOOD_CUT", 0, "WAITING", "W")];
  assert.equal(enforcedSequenceBlockers(cards[1], cards).length, 0);
});

test("only Super Admin, Admin, Office and Production may release the lock", () => {
  assert.deepEqual([...SEQUENCE_UNLOCK_ROLES].sort(), ["ADMIN", "OFFICE", "PRODUCTION", "SUPER_ADMIN"]);
});

test("the server gate: a worker-portal scan can never release; the roles set decides", () => {
  const src = readFileSync("src/api/routes/production-orders/_helpers.ts", "utf8");
  const fn = src.slice(src.indexOf("export function canSequenceUnlock("), src.indexOf("const SEQUENCE_DONE"));
  assert.match(fn, /if \(actor\.kind !== "USER"\) return false;/);
  assert.match(fn, /SEQUENCE_UNLOCK_ROLES\.has\(role\)/);
  assert.equal(/ANYONE/.test(fn), false, "the shadow-mode 'anyone may unlock' switch is gone");
});

test("the unlock report is closed to everyone outside the unlock roles", () => {
  const src = readFileSync("src/api/routes/production-orders.ts", "utf8");
  const h = src.slice(src.indexOf('app.get("/sequence-unlocks"'), src.indexOf('app.get("/sequence-unlocks"') + 900);
  assert.match(h, /if \(!SEQUENCE_UNLOCK_ROLES\.has\(role\)\)/);
});
