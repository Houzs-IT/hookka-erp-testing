// What the camera reads (owner 2026-12-27: "like the couriers"): the row under the
// line and no other, beside table lines and text, tilted, soft, dark, and a QR on
// creased plastic. Pictures are drawn (_scan-picture.mjs), so this runs anywhere.
import test from "node:test";
import assert from "node:assert/strict";
import jsQR from "jsqr";
import { pickAimed } from "../src/lib/scan/aim.ts";
import { createOwnReader } from "../src/lib/scan/reader.ts";
import { creased, photo, random, sheet, sticker } from "./_scan-picture.mjs";

const readQr = jsQR.default ?? jsQR;
const r = random(20261227);
const some = (n, of) => Array.from({ length: n }, () => of[Math.floor(r() * of.length)]).join("");
const rowCode = (dept) => `${dept}${some(8, "0123456789")}`;
const packing = () => `https://erp.hookka.com/p/${some(64, "0123456789abcdef")}?p=1`;

/** Picture after picture, as the camera gives them, until one is read. */
function read(paper, view, pictures) {
  const reader = createOwnReader({ readQr });
  for (let i = 0; i < pictures; i++) {
    const src = photo(paper, { ...view, seed: i + 1, x: (view.x ?? 0) + (r() - 0.5) * 0.4, y: (view.y ?? 0) + (r() - 0.5) * 0.4 });
    const aim = { x: src.width / 2, y: src.height / 2 };
    const hit = pickAimed(reader.look(src, aim).codes, aim);
    if (hit) return hit.code.text;
  }
  return null;
}

test("a sheet full of barcodes: the row under the line is read, whichever department it is", () => {
  // 14 Foam Cutting and 15 Fibre were not known as schedule barcodes before.
  const codes = ["01", "07", "14", "15", "08"].map(rowCode);
  const paper = sheet(codes);
  codes.forEach((want, i) => {
    assert.equal(read(paper, { y: paper.rowAt(i) + 1.5, tilt: i * 3 - 6 }, 2), want, `row ${i + 1}`);
  });
});

test("the same row from near, from far and in a dark corner", () => {
  const codes = ["03", "04", "05"].map(rowCode);
  const paper = sheet(codes);
  const at = { y: paper.rowAt(1) };
  assert.equal(read(paper, { ...at, fine: 14, w: 1000, soft: 2 }, 3), codes[1], "near, not sharp");
  assert.equal(read(paper, { ...at, fine: 5.5, soft: 0 }, 3), codes[1], "far");
  assert.equal(read(paper, { ...at, light: 0.25 }, 3), codes[1], "dark");
});

test("the line between two rows reads one of the two or nothing, never another number", () => {
  const codes = ["02", "06", "08"].map(rowCode);
  const paper = sheet(codes);
  const got = read(paper, { y: (paper.rowAt(0) + paper.rowAt(1)) / 2 }, 3);
  assert.ok(got === null || got === codes[0] || got === codes[1], String(got));
});

test("a sticker's QR: flat, tilted, small", () => {
  for (const view of [{ fine: 12 }, { fine: 9, tilt: 25 }, { fine: 7, soft: 1 }]) {
    const text = packing();
    assert.equal(read(sticker(text, 27.5), view, 4), text, JSON.stringify(view));
  }
});

test("a sticker on creased plastic is read, where the reader for flat codes fails", () => {
  const texts = [packing(), packing(), packing()];
  let flat = 0;
  texts.forEach((text, i) => {
    const paper = creased(sticker(text, 27.5), { high: 1.1, turn: 0.4 + i * 0.5 });
    const view = { fine: 12, w: 640, h: 640 };
    assert.equal(read(paper, view, 8), text);
    const p = photo(paper, view).part(0, 0, 640, 640, 1);
    if (readQr(p.data, p.width, p.height, { inversionAttempts: "dontInvert" })?.data === text) flat++;
  });
  assert.ok(flat < texts.length, "these creases must be hard enough to prove something");
});

test("paper without a code is not a code", () => {
  const text = { ink: (x, y) => (Math.abs(y % 6) < 2.2 && (Math.floor(x * 1.7) * 7919 + Math.floor(y * 1.9) * 104729) % 5 < 2 ? 1 : 0) };
  assert.equal(read(text, {}, 8), null);
});
