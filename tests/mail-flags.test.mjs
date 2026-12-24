// BUG-2026-12-25-963: rows after "Load more" never showed a new star. Star and
// read / unread now show at once and go back when the save is refused.
import test from "node:test";
import assert from "node:assert/strict";
import { withMarks, settleMark } from "../src/lib/mail-flags.ts";

const row = { id: "t1", starred: false, unread: false };
const mark = (flags, click = 1, doneOn) => ({ t1: { flags, click, doneOn } });
const listA = [row];
const listB = [{ ...row }];

test("shown while saving, and after success until a newer list arrives", () => {
  const saving = mark({ starred: true });
  assert.equal(withMarks(listA, saving, listA)[0].starred, true);
  const saved = settleMark(saving, "t1", 1, true, listA);
  assert.equal(withMarks(listA, saved, listA)[0].starred, true);
  assert.equal(withMarks(listB, saved, listB)[0].starred, false, "the server's own value counts again");
});

test("rows from Load more keep the mark", () => {
  const saved = settleMark(mark({ starred: true }), "t1", 1, true, listA);
  assert.equal(withMarks([row], saved, null)[0].starred, true);
});

test("a refused save takes the mark back", () => {
  const marks = settleMark(mark({ starred: true }), "t1", 1, false, listA);
  assert.equal(withMarks(listA, marks, listA)[0].starred, false);
});

test("the failure of an earlier click changes nothing", () => {
  const second = mark({ starred: false }, 2);
  assert.equal(settleMark(second, "t1", 1, false, listA), second);
});

test("opening after 'mark unread' shows read", () => {
  const marks = mark({ unread: false }, 2, listA);
  assert.equal(withMarks([{ ...row, unread: true }], marks, null)[0].unread, false);
});
