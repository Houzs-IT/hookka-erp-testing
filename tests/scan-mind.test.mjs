// When a code counts (owner 2026-12-27): on a sheet only the row the line rests on;
// a sticker at once; once per code; and scanning one after the other, the ones
// passed on the way do not count.
import test from "node:test";
import assert from "node:assert/strict";
import { coverOf } from "../src/lib/scan/cover.ts";
import { createMind } from "../src/lib/scan/mind.ts";

const SIZE = { width: 1080, height: 1920 };
const row = (text, y) => ({ text, kind: "bar", x: 540, y, width: 700, height: 190, angle: 0 });
const qr = (text, x = 540, y = 960) => ({ text, kind: "qr", x, y, width: 380, height: 380, angle: 0 });

/** A camera that gives a picture every `pace` ms. */
function camera(many = false, pace = 60) {
  const mind = createMind(0);
  let now = 0;
  const read = [];
  let last;
  return {
    mind,
    read,
    get last() { return last; },
    show(codes, ms, found) {
      for (const end = now + ms; now < end; now += pace) {
        last = mind.see({ codes, found: found ?? codes[0] ?? null }, SIZE, now, many);
        if (last.read) read.push(last.read.text);
      }
      return this;
    },
    now: () => now,
    wait(ms) { now += ms; return this; },
  };
}
const SHEET = [row("0100000001", 700), row("0100000002", 960), row("0100000003", 1220)];

test("a sheet of rows: only the one the line rests on, after the rest, and once", () => {
  const cam = camera();
  cam.show(SHEET, 240);
  assert.deepEqual(cam.read, [], "not at once: the phone may still be on its way");
  assert.ok(cam.last.view.rest > 0 && cam.last.view.rest < 1, "the line fills up meanwhile");
  cam.show(SHEET, 5000);
  assert.deepEqual(cam.read, ["0100000002"], "held on, it does not count again");
});

test("a slow phone, few pictures a second: the row still counts, and passing rows still do not", () => {
  for (const pace of [350, 700, 900]) {
    const cam = camera(false, pace);
    cam.show(SHEET, pace * 5);
    assert.deepEqual(cam.read, ["0100000002"], `${pace} ms`);
    const moving = camera(true, pace);
    for (let i = 0; i < 4; i++) moving.show([row(`010000000${i}`, 960)], pace);
    assert.deepEqual(moving.read, [], `${pace} ms, moving`);
  }
});

test("no picture for a while (a slow phone): a row that stayed under the line does not count again", () => {
  const cam = camera(true);
  cam.show(SHEET, 900);
  cam.mind.tap(0.5, 1220 / 1920, cam.now());
  cam.show(SHEET, 60);
  assert.deepEqual(cam.read, ["0100000002", "0100000003"], "the tapped one, at once");
  for (let i = 0; i < 3; i++) {
    cam.wait(1500);
    cam.show([SHEET[1]], 700);
  }
  assert.deepEqual(cam.read, ["0100000002", "0100000003"]);
  cam.show([], 1500).show([SHEET[1]], 900);
  assert.deepEqual(cam.read.slice(2), ["0100000002"], "really gone and back: it counts again");
});

test("moving on to the next row reads that one too", () => {
  const cam = camera(true);
  cam.show(SHEET, 800);
  cam.show([row("0100000001", 440), row("0100000002", 700), row("0100000003", 960)], 800);
  assert.deepEqual(cam.read, ["0100000002", "0100000003"]);
});

test("sweeping over the sheet reads nothing", () => {
  const cam = camera(true);
  for (let y = 0; y < 1200; y += 65) cam.show(SHEET.map((c) => ({ ...c, y: c.y + 600 - y })), 60);
  assert.deepEqual(cam.read, []);
});

test("one sticker is read at once; scanning many, a sticker passed on the way is not", () => {
  assert.deepEqual(camera().show([qr("a")], 60).read, ["a"]);
  const many = camera(true);
  many.show([qr("passed", 700)], 60);
  many.show([qr("wanted")], 600);
  assert.deepEqual(many.read, ["wanted"]);
});

test("a creased QR is read now and then only: its short wait goes on meanwhile", () => {
  const cam = camera(true);
  const found = { ...qr(""), cut: false, full: 0.9 };
  cam.show([qr("a")], 60).show([], 500, found);
  assert.deepEqual(cam.read, []);
  cam.show([qr("a")], 60);
  assert.deepEqual(cam.read, ["a"]);
});

test("the same sticker counts again only after it was gone for a while", () => {
  const cam = camera(true);
  cam.show([qr("a")], 600).show([], 600).show([qr("a")], 600);
  assert.deepEqual(cam.read, ["a"], "one blink of the camera is not a new scan");
  cam.show([], 1800).show([qr("a")], 600);
  assert.deepEqual(cam.read, ["a", "a"]);
});

test("two stickers next to each other are two, however the hand shakes or looks back", () => {
  const side = (dx) => [qr("a", 350 + dx), qr("b", 730 + dx)];
  const shaking = camera(true);
  for (let i = 0; i < 10; i++) shaking.show(side(i % 2 ? 20 : -20), 350);
  assert.deepEqual(shaking.read.sort(), ["a", "b"]);

  const back = camera(true);
  back.show(side(190), 600).show(side(-190), 600).show(side(190), 3000);
  assert.deepEqual(back.read, ["a", "b"]);
  assert.equal(back.last.view.rest, 1, "it shows that this one is in already");
  back.show([qr("b")], 1800).show(side(190), 600);
  assert.deepEqual(back.read, ["a", "b", "a"], "gone for a while: it counts again");
});

test("a tap reads also a code that counted just now", () => {
  const cam = camera(true);
  cam.show(SHEET, 800);
  cam.mind.tap(0.5, 0.5, cam.now());
  cam.show(SHEET, 60);
  assert.deepEqual(cam.read, ["0100000002", "0100000002"]);
});

test("a tap reads the row that was tapped, at once, and says when there is none", () => {
  const cam = camera();
  cam.mind.tap(0.5, 700 / 1920, cam.now());
  cam.show(SHEET, 60);
  assert.deepEqual(cam.read, ["0100000001"]);

  const empty = camera();
  empty.mind.tap(0.1, 0.1, 0);
  let missed = 0;
  for (let i = 0; i < 40; i++) if (empty.show([], 60).last.missed) missed++;
  assert.equal(missed, 1);
});

test("a code that cannot be read: nearer, focus on it, then say what helps; no wild zooming", () => {
  const cam = camera();
  const found = { kind: "qr", x: 500, y: 900, width: 120, height: 120, angle: 0, cut: false, full: 0.9 };
  let zooms = 0;
  let focused = 0;
  for (let i = 0; i < 100; i++) {
    const todo = cam.show([], 60, found).last;
    if (todo.zoomFor) zooms++;
    if (todo.focus) focused++;
  }
  assert.ok(zooms >= 1 && zooms <= 3, `${zooms} in six seconds`);
  assert.ok(focused >= 1);
  assert.equal(cam.last.stuck, true);
});

test("a tap on the screen lands on the same place of the camera picture, cut sides and all", () => {
  // A wide picture on an upright phone: only its middle is seen.
  const box = { left: 0, top: 50, width: 390, height: 700 };
  const { into, onto } = coverOf({ width: 1920, height: 1080 }, box);
  assert.deepEqual(into(195, 400), { x: 0.5, y: 0.5 });
  const corner = into(0, 50);
  assert.ok(corner.x > 0.3 && corner.x < 0.4 && Math.abs(corner.y) < 1e-9, "the left part is not on the screen");
  const back = onto(corner.x, corner.y);
  assert.ok(Math.hypot(back.x - 0, back.y - 50) < 1e-6);
});

test("the light goes on by itself only in the dark, and off again when it does not help", () => {
  const bright = createMind(0);
  const dark = createMind(0);
  const told = [];
  for (let now = 0; now < 12_000; now += 60) {
    assert.equal(bright.see({ codes: [], found: null, light: 140 }, SIZE, now, false).torch, undefined, "a hot spot on plastic film hides the code");
    const { torch } = dark.see({ codes: [], found: null, light: 20 }, SIZE, now, false);
    if (torch !== undefined) told.push(torch);
  }
  assert.deepEqual(told, [true, false]);
});
