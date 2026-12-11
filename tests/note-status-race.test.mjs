// ---------------------------------------------------------------------------
// Credit / debit note post and Back to Draft run once (R&D 2026-12-11 #1).
// Two tabs, a double tap or a retry each read DRAFT and each reduced the
// invoice and customer A/R. The status batch now opens with a row-locked
// check that fails the whole batch when the status moved after the read.
// The PUT accepts only DRAFT / APPROVED / POSTED, and approvedBy is the
// signed-in user, not the request body.
// No local Postgres here, so the race itself is not run: the guard SQL and
// its error match are tested, and the four handlers are pinned to use them.
// ---------------------------------------------------------------------------
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { NOTE_STATUS_MOVED, isNoteStatusMoved, noteStatusGuard } from "../src/api/lib/note-ledger.ts";

const read = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");

test("guard locks the note row and fails when its status is not the one read", () => {
  const seen = [];
  const db = { prepare: (sql) => ({ bind: (...a) => { seen.push({ sql, a }); return { sql, a }; } }) };
  noteStatusGuard(db, "credit_note", "cn-1", "DRAFT");
  noteStatusGuard(db, "debit_note", "dn-1", "POSTED");
  assert.match(seen[0].sql, /FROM credit_notes WHERE id = \? FOR UPDATE$/);
  assert.match(seen[1].sql, /FROM debit_notes WHERE id = \? FOR UPDATE$/);
  // ELSE names a column, so Postgres cannot fold the CAST into an error
  // that fires even when the status still matches.
  assert.match(seen[0].sql, /CASE WHEN status IS NOT DISTINCT FROM \? THEN 1\s+ELSE CAST\('NOTE_STATUS_MOVED ' \|\| id AS INTEGER\) END/);
  assert.deepEqual(seen.map((s) => s.a), [["DRAFT", "cn-1"], ["POSTED", "dn-1"]]);
});

test("only the guard's error counts as a moved status", () => {
  assert.equal(NOTE_STATUS_MOVED, "NOTE_STATUS_MOVED");
  assert.equal(isNoteStatusMoved(new Error('invalid input syntax for type integer: "NOTE_STATUS_MOVED cn-1"')), true);
  assert.equal(isNoteStatusMoved(new Error("division by zero")), false);
  assert.equal(isNoteStatusMoved(undefined), false);
});

for (const [file, kind, label] of [
  ["src/api/routes/credit-notes.ts", "credit_note", "Credit"],
  ["src/api/routes/debit-notes.ts", "debit_note", "Debit"],
]) {
  test(`${label} note post and unpost batches open with the guard and answer 409`, () => {
    const src = read(file);
    const guarded = src.match(new RegExp(`noteStatusGuard\\(c\\.var\\.DB, "${kind}", id, existing\\.status\\)`, "g")) ?? [];
    assert.equal(guarded.length, 2, "PUT /:id and POST /:id/unpost");
    const caught = src.match(/catch \(e\) \{\s*if \(isNoteStatusMoved\(e\)\) \{[\s\S]{0,300}?409/g) ?? [];
    assert.equal(caught.length, 2);
  });

  test(`${label} note PUT refuses an unknown status and ignores a typed approvedBy`, () => {
    const src = read(file);
    assert.doesNotMatch(src, /body\.approvedBy \|\| "Admin"/);
    assert.match(src, /!\["DRAFT", "APPROVED", "POSTED"\]\.includes\(body\.status\)[\s\S]{0,200}400/);
    assert.match(src, /approvedBy = await actorName\(c\)/);
  });
}

test("a credit note created already issued is approved by the signed-in user", () => {
  const src = read("src/api/routes/credit-notes.ts");
  assert.doesNotMatch(src, /\? body\.approvedBy\s*:/);
  assert.match(src, /isIssuedStatus\(requestedStatus\) \? await actorName\(c\) : null/);
});
