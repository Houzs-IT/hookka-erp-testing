// The fold rule: folding or unfolding a touch device in the middle of work must
// not remount what the person is working in. React keeps a component only while
// it has the same type in the same slot, so that is what is checked here; the
// hooks and the sheet are run through the server renderer (it re-renders after a
// render-phase state change, keeping state). No browser: what a real resize
// keeps on screen is NOT proven by this file.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import React, { createElement as h, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SplitFrame, SplitPane } from "../src/pages/m/lib/split-pane.tsx";
import { showsTabletGrid, useAutoOpenFirst } from "../src/pages/m/lib/touch.ts";

// tsx under node:test compiles JSX with the classic transform.
globalThis.React = React;
register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { Sheet } = await import("../src/pages/m/components/Sheet.tsx");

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

/** Renders with a pointer of the given kind, `from` first and then `to`. */
function resized(coarse, from, to, useProbe) {
  globalThis.matchMedia = () => ({ matches: coarse });
  function Harness() {
    const [split, setSplit] = useState(from);
    const out = useProbe(split);
    if (split !== to) setSplit(to);
    return out;
  }
  try {
    return renderToStaticMarkup(h(Harness));
  } finally {
    delete globalThis.matchMedia;
  }
}

const autoOpens = (coarse, from, to) =>
  resized(coarse, from, to, function useProbe(split) { return String(useAutoOpenFirst(split)); });

test("auto-open: not after an unfold on touch; as before with a mouse or opened split", () => {
  assert.equal(autoOpens(true, false, true), "false");
  assert.equal(autoOpens(true, true, true), "true");
  assert.equal(autoOpens(false, false, true), "true");
});

test("a list shown split is still there after the fold", () => {
  // Called as a hook, so its state lives through the harness's two renders.
  const pane = function useProbe(split) { return SplitPane({ split, view: "mobile", divider: "#000", left: "LIST", right: "DETAIL" }); };
  assert.match(resized(true, true, false, pane), /data-split-list-hidden.*LIST.*DETAIL/);
  assert.doesNotMatch(resized(true, false, false, pane), /LIST/);
});

test("a folded list's sheet keeps its backdrop: a tap outside must not reach the detail", () => {
  const sheet = h(Sheet, { open: true, onClose() {}, title: "Filter" }, "body");
  const html = renderToStaticMarkup(
    h(SplitFrame, { view: "mobile", divider: "#000", touch: true, split: false, keepList: true, left: sheet, right: "DETAIL" }),
  );
  const backdrop = html.match(/<div([^>]*)><div[^>]*role="dialog"/)?.[1];
  assert.ok(backdrop, "the backdrop is the dialog's parent");
  // The attributes the hidden list's "visible again" rule reaches.
  const css = html.match(/<style>(.*?)<\/style>/s)[1];
  const shown = [...css.matchAll(/\[data-split-list-hidden\] \[([a-z-]+)[\]=]/g)].map((m) => m[1]);
  assert.ok(shown.some((attr) => backdrop.includes(` ${attr}=`)), `${shown} does not reach the backdrop`);
});

test("every in-place backdrop with a dialog inside is marked", () => {
  for (const f of ["components/Sheet", "components/QrModal", "screens/cases/case-overlay"]) {
    assert.match(src(`m/${f}.tsx`), /<div\s+data-overlay-backdrop/, f);
  }
});

test("suppliers: the card grid only on a tablet with no detail beside it or coming", () => {
  assert.equal(showsTabletGrid("tablet-landscape", false, false), true); // unfolded on the list
  assert.equal(showsTabletGrid("tablet-landscape", false, true), false);
  assert.equal(showsTabletGrid("tablet-landscape", true, false), false);
  assert.equal(showsTabletGrid("phone", false, false), false);
  assert.match(src("m/screens/suppliers/SuppliersScreen.tsx"), /tabletGrid = showsTabletGrid\(layout\.mode, inPane, autoOpen\)/);
});

test("R&D: a tab tap opens a first project only where the list itself would", () => {
  assert.match(src("m/screens/rd/RdScreen.tsx"), /const f = autoOpen \? listFor\(k\)/);
});

// A hidden list lasts only while its module's detail is on screen.
test("each module's split has its own key, so one module's hidden list never carries into another", () => {
  const uses = src("m/MobileLayout.tsx").match(/<TwoPane\b[^\n]*\n?[^\n]*/g);
  assert.ok(uses.length >= 3);
  for (const use of uses) assert.match(use, /key=/);
});
