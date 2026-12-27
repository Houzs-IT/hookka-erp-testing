// One look at the camera picture: which codes are in it, and where.
//
// Android phones bring their own reader (camera-reader.ts). An iPhone has none:
// there the code is found first (find-code.ts), cut out at full sharpness and
// read. A barcode with line-code.ts; a QR in turn with jsQR, which is quick on a
// flat sticker, and with bent-code.ts, which follows creased plastic. The whole
// picture made smaller, the only way before, still runs in between, so nothing
// that was read before is lost.

import type { Seen } from "./aim";
import { createMemory, readBent } from "./bent-code";
import { findCode, type Found, type Picture } from "./find-code";
import { readLines } from "./line-code";
import { readSquares } from "./qr-squares";

interface Pixels extends Picture {
  data: Uint8ClampedArray;
}
/** A picture that gives any part of itself, made larger or smaller. */
export interface Source {
  width: number;
  height: number;
  part(x: number, y: number, width: number, height: number, scale: number): Pixels | null;
}
interface Point {
  x: number;
  y: number;
}
export type ReadQr = (
  data: Uint8ClampedArray,
  width: number,
  height: number,
  options: { inversionAttempts: "dontInvert" | "attemptBoth" },
) => { data: string; location: { topLeftCorner: Point; topRightCorner: Point; bottomLeftCorner: Point; bottomRightCorner: Point } } | null;
/** The spare reader for the whole picture; null = nothing. */
export type ReadAny = (data: Uint8ClampedArray, width: number, height: number) => string | null;

export interface Look {
  codes: Seen[];
  /** Something that looks like a code, read or not; undefined = not searched in this picture. */
  found?: Found | null;
  /** Brightness of the middle of the picture, 0..255; not told with every look. */
  light?: number;
}
/** Readers that are loaded later: null until they are there. */
export interface Helpers {
  readQr: ReadQr | null;
  spare?: ReadAny | null;
}

const SMALL = 360; // short side of the picture the search runs on
const BIGGEST = 900; // longest side of a cut-out for jsQR
const BENT = 480; // side of a cut-out for the reader of creased codes

function box(src: Source, cx: number, cy: number, w: number, h: number) {
  const x = Math.max(0, Math.round(cx - w / 2));
  const y = Math.max(0, Math.round(cy - h / 2));
  return { x, y, w: Math.min(src.width - x, Math.round(w)), h: Math.min(src.height - y, Math.round(h)) };
}

function lightOf({ data, width, height, step }: Picture): number {
  const pick = step === 4 ? 1 : 0;
  let sum = 0;
  let count = 0;
  for (let y = height >> 2; y < (height * 3) >> 2; y += 8) {
    for (let x = width >> 2; x < (width * 3) >> 2; x += 8) {
      sum += data[(y * width + x) * step + pick];
      count++;
    }
  }
  return count ? sum / count : 255;
}

/** Where the code is, and how bright the picture is. */
export function searchIn(src: Source, aim: Point): Look {
  const k = SMALL / Math.min(src.width, src.height);
  const small = src.part(0, 0, src.width, src.height, k);
  if (!small) return { codes: [], found: null };
  const f = findCode(small, { x: aim.x * k, y: aim.y * k });
  const found = f && { ...f, x: f.x / k, y: f.y / k, width: f.width / k, height: f.height / k };
  return { codes: [], found, light: lightOf(small) };
}

function readBars(src: Source, aim: Point, found: Found | null | undefined): Seen[] {
  // Wide and low; a square when the bars lie across the phone.
  const steep = found?.kind === "bar" && Math.abs(found.angle) > 25;
  const b = steep ? box(src, aim.x, aim.y, src.width * 0.8, src.width * 0.8) : box(src, aim.x, aim.y, src.width, src.width * 0.32);
  const pic = src.part(b.x, b.y, b.w, b.h, 1);
  if (!pic) return [];
  return readLines(pic, { x: aim.x - b.x, y: aim.y - b.y }).map((c) => ({ ...c, kind: "bar" as const, x: c.x + b.x, y: c.y + b.y }));
}

/** A QR by its corners (top left, top right, bottom right, bottom left) in the whole picture. */
function seenQr(text: string, corners: readonly Point[]): Seen {
  const [a, b, c, d] = corners;
  const size = (Math.hypot(b.x - a.x, b.y - a.y) + Math.hypot(d.x - a.x, d.y - a.y)) / 2;
  return {
    text,
    kind: "qr",
    x: (a.x + b.x + c.x + d.x) / 4,
    y: (a.y + b.y + c.y + d.y) / 4,
    width: size,
    height: size,
    angle: (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI,
  };
}

function readCut(src: Source, cx: number, cy: number, side: number, scale: number, readQr: ReadQr): Seen | null {
  const b = box(src, cx, cy, side, side);
  if (b.w < 40 || b.h < 40) return null;
  const pic = src.part(b.x, b.y, b.w, b.h, scale);
  const got = pic && readQr(pic.data, pic.width, pic.height, { inversionAttempts: "dontInvert" });
  if (!got?.data) return null;
  const { topLeftCorner: a, topRightCorner: r, bottomLeftCorner: l, bottomRightCorner: d } = got.location;
  return seenQr(got.data, [a, r, d, l].map((p) => ({ x: b.x + p.x / scale, y: b.y + p.y / scale })));
}

/**
 * The own readers. Each picture tries another way, and the squares of a creased
 * code are added up from picture to picture.
 */
export function createOwnReader(helpers: Helpers) {
  const memory = createMemory();
  let turn = -1;
  let quiet = 0;

  function readCreased(src: Source, place: { x: number; y: number }, size: number): Seen | null {
    const b = box(src, place.x, place.y, size * 1.4, size * 1.4);
    if (b.w < 60 || b.h < 60) return null;
    const scale = Math.min(2, BENT / Math.max(b.w, b.h));
    const pic = src.part(b.x, b.y, b.w, b.h, scale);
    const got = pic && readBent(pic, size * scale);
    if (!got) return null;
    const all = got.text ? null : memory.add(got.squares);
    const text = got.text ?? (all && readSquares(all.dark, all.size));
    if (!text) return null;
    memory.clear();
    return seenQr(text, got.squares.corners.map((p) => ({ x: b.x + p.x / scale, y: b.y + p.y / scale })));
  }

  return {
    look(src: Source, aim: Point): Look {
      turn++;
      const seen = searchIn(src, aim);
      const { found } = seen;
      const got = (codes: Seen[]): Look => ({ ...seen, codes });
      // The barcode under the line: quick, so in every picture.
      const bars = readBars(src, aim, found);
      if (bars.length) return got(bars);
      const { readQr, spare } = helpers;
      const short = Math.min(src.width, src.height);
      quiet = found ? 0 : quiet + 1;
      // Plain wall or floor: only now and then, in case the search is wrong.
      if (quiet > 3 && turn % 3) return seen;

      const size = found ? Math.max(found.width, found.height) : short * 0.5;
      const isQr = found?.kind === "qr" && size > short * 0.08 && size < short * 1.1;
      if (isQr && turn % 2) {
        const qr = readCreased(src, found, size);
        if (qr) return got([qr]);
      }
      if (!readQr) return seen;
      if (!(isQr && turn % 2)) {
        const here = isQr && turn % 6 !== 4;
        const side = here ? Math.min(size * 1.35, src.height) : short * 0.7;
        // Fine modules are read better enlarged, a soft picture better made smaller.
        const fit = Math.min(side < 450 ? 2 : 1, BIGGEST / side);
        const scale = turn % 4 === 2 && side >= 450 ? fit / 2 : fit;
        const qr = readCut(src, here ? found.x : aim.x, here ? found.y : aim.y, side, scale, readQr);
        if (qr) return got([qr]);
      }
      if (turn % 8 === 7) {
        const whole = Math.min(1, 1440 / Math.max(src.width, src.height));
        const pic = src.part(0, 0, src.width, src.height, whole);
        const qr = pic && readQr(pic.data, pic.width, pic.height, { inversionAttempts: "attemptBoth" });
        if (qr?.data) {
          const { topLeftCorner: a, topRightCorner: b, bottomRightCorner: c, bottomLeftCorner: d } = qr.location;
          return got([seenQr(qr.data, [a, b, c, d].map((p) => ({ x: p.x / whole, y: p.y / whole })))]);
        }
        const text = pic && spare?.(pic.data, pic.width, pic.height);
        if (text) {
          // It does not say where. A barcode never comes from here while others stand beside it.
          if (/^\d+$/.test(text)) return seen;
          return got([{ text, kind: "qr", x: aim.x, y: aim.y, width: short * 0.35, height: short * 0.35, angle: 0 }]);
        }
      }
      return seen;
    },
    /** Another code: the squares of the last one are of no use. */
    forget: () => memory.clear(),
  };
}
export type OwnReader = ReturnType<typeof createOwnReader>;
