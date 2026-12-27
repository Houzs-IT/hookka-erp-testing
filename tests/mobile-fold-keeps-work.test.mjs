// The fold rule: folding or unfolding a touch device in the middle of work must
// not remount what the person is working in. React keeps a component only while
// it has the same type in the same slot, so that is what is checked here. No
// browser: what a real resize keeps on screen is NOT proven by this file.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React, { createElement as h } from "react";
import { SplitFrame } from "../src/pages/m/lib/split-pane.tsx";

// tsx under node:test compiles JSX with the classic transform.
globalThis.React = React;

const src = (p) => readFileSync(new URL(`../src/pages/${p}`, import.meta.url), "utf8");

const detail = h("div", null, "detail");
const list = h("div", null, "list");
const frame = (o) => SplitFrame({ view: "mobile", divider: "#000", left: list, right: detail, keepList: false, ...o });

/** Type of every step from the frame down to the detail, with its slot. */
function pathToDetail(el) {
  const kids = [el.props.children].flat();
  const slot = kids.findIndex((k) => k?.props?.children === detail);
  assert.notEqual(slot, -1, "the frame renders the detail");
  return [el.type, slot, kids[slot].type];
}

test("touch: the detail keeps its slot whether the split is shown or not", () => {
  const folded = pathToDetail(frame({ touch: true, split: false }));
  assert.deepEqual(pathToDetail(frame({ touch: true, split: true, keepList: true })), folded);
  assert.deepEqual(pathToDetail(frame({ touch: true, split: false, keepList: true })), folded);
});

test("touch: a list that was shown stays mounted when folded; one never shown is not mounted", () => {
  const listSlot = (el) => [el.props.children].flat()[0];
  assert.ok(!listSlot(frame({ touch: true, split: false })), "a phone never mounts the list");
  const shown = listSlot(frame({ touch: true, split: true, keepList: true }));
  const folded = listSlot(frame({ touch: true, split: false, keepList: true }));
  assert.equal(folded.type, shown.type);
  assert.equal(folded.props.children, list);
});

test("mouse: folded renders the detail alone, as before", () => {
  assert.equal(frame({ touch: false, split: false }).props.children, detail);
});

test("callers never choose between the split and the bare detail themselves", () => {
  for (const f of [
    "m/MobileLayout.tsx",
    "m/screens/comms/mail/MailScreens.tsx",
    "m/screens/comms/meetings/MeetingsScreen.tsx",
    "m/screens/comms/it-support/ItSupportScreen.tsx",
  ]) {
    assert.doesNotMatch(src(f), /canSplitDetail \?\s*\(?\s*<(TwoPane|CommsSplit)/, f);
  }
});

test("unfolding does not move a person off a list by opening its first row", () => {
  for (const f of ["suppliers/SuppliersScreen", "threepl/ThreePlScreen", "rd/RdScreen"]) {
    const code = src(`m/screens/${f}.tsx`);
    assert.match(code, /useAutoOpenFirst\(/, f);
    assert.match(code, /autoOpen && !openId && first/, f);
  }
});

test("the sign-in code survives the phone/desktop swap: the page holds it", () => {
  assert.doesNotMatch(src("login-code-step.tsx"), /useState\(""\)/);
  assert.equal(src("login.tsx").match(/setCode=\{setCode\}/g)?.length, 2);
});
