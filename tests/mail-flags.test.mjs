// BUG-2026-12-25-963: rows after "Load more" never showed a new star. Star and
// read / unread now show at once and go back when the save is refused.
import test from "node:test";
import assert from "node:assert/strict";
import { withMarks, addMark, settleMark } from "../src/lib/mail-flags.ts";

const row = { id: "t1", starred: false, unread: false };
const listA = [row];
const listB = [{ ...row }];
const click = (marks, flag, value, n) => addMark(marks, "t1", flag, value, n);
const answer = (marks, flag, value, n, ok) => settleMark(marks, "t1", flag, n, value, ok, listA);
const save = (marks, flag, value, n) => answer(click(marks, flag, value, n), flag, value, n, true);
// what opening a conversation writes
const open = (marks, n) => addMark(marks, "t1", "unread", false, n, listA);
const more = (marks) => withMarks([row], marks, null)[0];

test("shown while saving, and after success until a newer list arrives", () => {
  const saving = click({}, "starred", true, 1);
  assert.equal(withMarks(listA, saving, listA)[0].starred, true);
  const saved = answer(saving, "starred", true, 1, true);
  assert.equal(withMarks(listA, saved, listA)[0].starred, true);
  assert.equal(withMarks(listB, saved, listB)[0].starred, false, "the server's own value counts again");
});

test("rows from Load more keep the mark", () => {
  assert.equal(more(save({}, "starred", true, 1)).starred, true);
});

test("a saved star stays when the row is opened and then marked read", () => {
  let marks = open(save({}, "starred", true, 1), 2);
  assert.equal(more(marks).starred, true);
  marks = save(marks, "unread", false, 3);
  assert.equal(more(marks).starred, true);
});

test("opening while the star is still saving keeps the star", () => {
  const marks = open(click({}, "starred", true, 1), 2);
  assert.equal(more(marks).starred, true);
  assert.equal(more(answer(marks, "starred", true, 1, true)).starred, true);
});

test("a refused save takes the mark back", () => {
  const marks = answer(click({}, "starred", true, 1), "starred", true, 1, false);
  assert.equal(more(marks).starred, false);
});

test("a refused save goes back to the last saved value", () => {
  const marks = click(save({}, "starred", true, 1), "starred", false, 2);
  assert.equal(more(answer(marks, "starred", false, 2, false)).starred, true);
});

test("the failure of an earlier click changes nothing", () => {
  const second = click(click({}, "starred", true, 1), "starred", false, 2);
  assert.equal(answer(second, "starred", true, 1, false), second);
});

test("an earlier click that was saved is what a later refusal goes back to, in either order", () => {
  const both = click(click({}, "starred", true, 1), "starred", false, 2);
  const firstThenRefusal = answer(answer(both, "starred", true, 1, true), "starred", false, 2, false);
  assert.equal(more(firstThenRefusal).starred, true);
  const refusalThenFirst = answer(answer(both, "starred", false, 2, false), "starred", true, 1, true);
  assert.equal(more(refusalThenFirst).starred, true);
});

test("opening after 'mark unread' shows read", () => {
  const marks = open(save({}, "unread", true, 1), 2);
  assert.equal(withMarks([{ ...row, unread: true }], marks, null)[0].unread, false);
});
