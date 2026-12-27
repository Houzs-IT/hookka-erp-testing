// Code 128 read along straight lines of a grey picture: the barcode of a
// schedule line and of a production order.
//
// A general reader first turns the line into black and white and then measures
// the bars. In a slightly soft picture the thin bars are gone by then, and it
// insists on an empty margin that the printed schedule does not have. This one
// takes the place where the brightness changes as the edge of a bar: that place
// stays right when the picture is soft.
//
// A wrong number cannot pass: the code carries its own check symbol, and
// `readLines` wants the same number from two lines.

import { isBarcodeToken } from "../job-card-id";
import type { Picture } from "./find-code";

/** Bar and gap widths of the 107 symbols; 103-105 start a code, 106 ends it. */
const SYMBOLS = (
  "212222222122222221121223121322131222122213122312132212221213221312231212112232122132122231113222" +
  "123122123221223211221132221231213212223112312131311222321122321221312212322112322211212123212321" +
  "232121111323131123131321112313132113132311211313231113231311112133112331132131113123113321133121" +
  "313121211331231131213113213311213131311123311321331121312113312311332111314111221411431111111224" +
  "111422121124121421141122141221112214112412122114122411142112142211241211221114413111241112134111" +
  "111242121142121241114212124112124211411212421112421211212141214121412121111143111341131141114113" +
  "114311411113411311113141114131311141411131211412211214211232"
)
  .match(/.{6}/g)!
  .map((s) => [...s].map(Number));

const START_A = 103;
const START_B = 104;
const START_C = 105;
const STOP = [2, 3, 3, 1, 1, 1, 2];

// Distance from one edge to the next edge of the same kind. Ink that spreads, or
// a threshold that sits too high, moves both edges the same way: these four
// distances stay right where the single widths do not.
const pairs = (w: ArrayLike<number>, at = 0): [number, number, number, number] => [
  w[at] + w[at + 1],
  w[at + 1] + w[at + 2],
  w[at + 2] + w[at + 3],
  w[at + 3] + w[at + 4],
];
const PAIRS = SYMBOLS.map((s) => pairs(s));
const STOP_PAIRS = pairs(STOP);

/** How far (in bar units) one distance may be off. */
const LOOSE = 0.72;

export interface Edges {
  /** Where the brightness changes, in samples from the start of the line. */
  at: number[];
  /** Width from edge i to edge i + 1. */
  wide: number[];
  /** Index of the first edge that goes from light to dark: 0 or 1. */
  firstDark: number;
}

/**
 * The edges of one line of brightness values. `share` = how much of the local
 * contrast a change needs to count: thin bars in a soft picture are pale.
 */
export function edgesOf(line: ArrayLike<number>, share = 0.16): Edges {
  const n = line.length;
  const at: number[] = [];
  const none: Edges = { at, wide: [], firstDark: 0 };
  if (n < 40) return none;
  // Contrast around each spot: a shadow over half of the code must not hide it.
  const BLOCK = 32;
  const blocks = Math.ceil(n / BLOCK);
  const low = new Array<number>(blocks).fill(255);
  const high = new Array<number>(blocks).fill(0);
  for (let i = 0; i < n; i++) {
    const b = (i / BLOCK) | 0;
    const v = line[i];
    if (v < low[b]) low[b] = v;
    if (v > high[b]) high[b] = v;
  }
  const need = new Array<number>(blocks);
  for (let b = 0; b < blocks; b++) {
    let lo = 255;
    let hi = 0;
    for (let k = Math.max(0, b - 2); k <= Math.min(blocks - 1, b + 2); k++) {
      if (low[k] < lo) lo = low[k];
      if (high[k] > hi) hi = high[k];
    }
    need[b] = Math.max(5, (hi - lo) * share);
  }
  // Walk from turning point to turning point; one that is too small is noise.
  let from = 0; // last turning point
  let best = 0; // furthest point since then, in the running direction
  let dir = 0; // 1 = getting lighter, -1 = getting darker
  const turns: number[] = [];
  const dirs: number[] = [];
  for (let i = 1; i < n; i++) {
    const v = line[i];
    const enough = need[(i / BLOCK) | 0];
    if (dir === 0) {
      if (Math.abs(v - line[from]) >= enough) {
        dir = v > line[from] ? 1 : -1;
        turns.push(from);
        best = i;
      }
      continue;
    }
    if ((v - line[best]) * dir > 0) {
      best = i;
    } else if ((line[best] - v) * dir >= enough) {
      turns.push(best);
      dirs.push(dir);
      from = best;
      best = i;
      dir = -dir;
    }
  }
  if (dir !== 0) {
    turns.push(best);
    dirs.push(dir);
  }
  if (dirs.length < 2) return none;
  // One edge between two turning points: the balance point of the change.
  for (let k = 0; k < dirs.length; k++) {
    let sum = 0;
    let where = 0;
    for (let i = turns[k]; i < turns[k + 1]; i++) {
      const d = (line[i + 1] - line[i]) * dirs[k];
      if (d <= 0) continue;
      sum += d;
      where += d * (i + 0.5);
    }
    at.push(sum > 0 ? where / sum : (turns[k] + turns[k + 1]) / 2);
  }
  const wide = new Array<number>(at.length - 1);
  for (let i = 0; i + 1 < at.length; i++) wide[i] = at[i + 1] - at[i];
  return { at, wide, firstDark: dirs[0] === -1 ? 0 : 1 };
}

/** The symbol whose distances fit best; -1 = none is near enough. */
function symbolAt(wide: number[], at: number, unit: number, from: number, to: number): number {
  const [a, b, c, d] = pairs(wide, at);
  const ea = a / unit;
  const eb = b / unit;
  const ec = c / unit;
  const ed = d / unit;
  let best = -1;
  let least = Infinity;
  for (let s = from; s <= to; s++) {
    const p = PAIRS[s];
    const da = Math.abs(ea - p[0]);
    if (da > LOOSE) continue;
    const db = Math.abs(eb - p[1]);
    if (db > LOOSE) continue;
    const dc = Math.abs(ec - p[2]);
    if (dc > LOOSE) continue;
    const dd = Math.abs(ed - p[3]);
    if (dd > LOOSE) continue;
    const off = da * da + db * db + dc * dc + dd * dd;
    if (off < least) {
      least = off;
      best = s;
    }
  }
  return best;
}

const width6 = (w: number[], at: number) => w[at] + w[at + 1] + w[at + 2] + w[at + 3] + w[at + 4] + w[at + 5];

function isStop(wide: number[], at: number, unit: number): boolean {
  if (at + 6 >= wide.length) return false;
  const p = pairs(wide, at);
  for (let i = 0; i < 4; i++) if (Math.abs(p[i] / unit - STOP_PAIRS[i]) > LOOSE) return false;
  // The last gap and bar: 1 and 2 units.
  return Math.abs((wide[at + 5] + wide[at + 6]) / unit - 3) < 1;
}

/** Symbols to text; "" when a set is used in a way we do not print. */
function textOf(symbols: number[]): string {
  let set = symbols[0] === START_A ? "A" : symbols[0] === START_B ? "B" : "C";
  let shift = false;
  let text = "";
  for (let i = 1; i < symbols.length - 1; i++) {
    const s = symbols[i];
    const now = shift ? (set === "A" ? "B" : "A") : set;
    shift = false;
    if (set === "C") {
      if (s < 100) text += String(s).padStart(2, "0");
      else if (s === 100) set = "B";
      else if (s === 101) set = "A";
      continue; // 102 = a marker without text
    }
    if (s < 96) text += String.fromCharCode(now === "A" && s >= 64 ? s - 64 : s + 32);
    else if (s === 98) shift = true;
    else if (s === 99) set = "C";
    else if (s === 100 && set === "A") set = "B";
    else if (s === 101 && set === "B") set = "A";
  }
  return text;
}

export interface LineCode {
  text: string;
  /** First and last edge of the code, in samples. */
  from: number;
  to: number;
  /** Samples per thinnest bar. */
  unit: number;
  /** Empty space in front of the code, in thinnest bars. */
  margin: number;
}

/** Our own prints, a schedule line and a production order: table lines stand right beside them. */
const isOurs = (text: string) => isBarcodeToken(text) || /^90\d{14}$/.test(text);

/** Every complete Code 128 on a line that is read from left to right. */
export function codesOnLine({ at, wide, firstDark }: Edges): LineCode[] {
  const out: LineCode[] = [];
  for (let i = firstDark; i + 24 < wide.length; i += 2) {
    const first = width6(wide, i);
    const unit0 = first / 11;
    const start = symbolAt(wide, i, unit0, START_A, START_C);
    if (start < 0) continue;
    const symbols = [start];
    let unit = unit0;
    let pos = i + 6;
    let end = -1;
    while (pos + 5 < wide.length && symbols.length < 40) {
      if (symbols.length >= 3 && isStop(wide, pos, unit)) {
        end = pos + 7;
        break;
      }
      const u = width6(wide, pos) / 11;
      if (u < unit * 0.8 || u > unit * 1.25) break; // another code, or no code
      const s = symbolAt(wide, pos, u, 0, 102);
      if (s < 0) break;
      symbols.push(s);
      unit = unit * 0.5 + u * 0.5;
      pos += 6;
    }
    if (end < 0) continue;
    let sum = symbols[0];
    for (let k = 1; k < symbols.length - 1; k++) sum += symbols[k] * k;
    if (sum % 103 !== symbols[symbols.length - 1]) continue;
    const text = textOf(symbols);
    const margin = (i > 0 ? wide[i - 1] : at[0]) / unit0;
    // Every other print keeps the empty space that a barcode must have in front.
    if (!text || (margin < 4 && !isOurs(text))) continue;
    out.push({ text, from: at[i], to: at[end], unit, margin });
    i = end - 1; // goes on behind this code
    if ((i - firstDark) % 2) i++;
    i -= 2;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Lines through a picture
// ---------------------------------------------------------------------------

/**
 * Brightness along a line through (x, y), one value per pixel of the longer
 * direction; three lines side by side are averaged against noise.
 */
export function lineThrough(pic: Picture, x: number, y: number, angle: number): Float32Array {
  const { data, width, height, step } = pic;
  const pick = step === 4 ? 1 : 0;
  const rad = (angle * Math.PI) / 180;
  const flat = Math.abs(Math.cos(rad)) >= Math.abs(Math.sin(rad));
  const n = flat ? width : height;
  const limit = flat ? height : width;
  const slope = flat ? Math.tan(rad) : 1 / Math.tan(rad);
  const out = new Float32Array(n);
  const along = flat ? step : width * step;
  const aside = flat ? width * step : step;
  let from = n;
  let to = -1;
  for (let i = 0; i < n; i++) {
    const q = flat ? y + (i - x) * slope : x + (i - y) * slope;
    const q0 = Math.floor(q);
    if (q0 < 1 || q0 + 2 >= limit) continue;
    if (i < from) from = i;
    to = i;
    const f = q - q0;
    const k = i * along + q0 * aside + pick;
    // lines at -1, 0 and +1, each between two pixels
    out[i] = ((1 - f) * data[k - aside] + data[k] + data[k + aside] + f * data[k + 2 * aside]) / 3;
  }
  // A slanted line leaves the picture: hold the last value, that is no edge.
  if (to < from) return new Float32Array(0);
  for (let i = 0; i < from; i++) out[i] = out[from];
  for (let i = to + 1; i < n; i++) out[i] = out[to];
  return out;
}

/** Direction across the bars around a spot, in degrees; null = no bars there. */
export function barsAt({ data, width, height, step }: Picture, x: number, y: number, reach: number): number | null {
  const pick = step === 4 ? 1 : 0;
  const down = width * step;
  const x0 = Math.max(0, Math.round(x - reach));
  const x1 = Math.min(width - 3, Math.round(x + reach));
  const y0 = Math.max(0, Math.round(y - reach / 8));
  const y1 = Math.min(height - 3, Math.round(y + reach / 8));
  let xx = 0;
  let yy = 0;
  let xy = 0;
  for (let r = y0; r <= y1; r += 2) {
    for (let c = x0; c <= x1; c++) {
      const i = r * down + c * step + pick;
      const gx = data[i + 2 * step] - data[i];
      const gy = data[i + 2 * down] - data[i];
      xx += gx * gx;
      yy += gy * gy;
      xy += gx * gy;
    }
  }
  const all = xx + yy;
  if (all < 40 * (x1 - x0) * ((y1 - y0) / 2 + 1)) return null;
  if (Math.hypot(xx - yy, 2 * xy) / all < 0.7) return null;
  return (0.5 * Math.atan2(2 * xy, xx - yy) * 180) / Math.PI;
}

export interface Bar {
  text: string;
  /** Middle, length across the bars, height of the bars (pixels) and direction (degrees). */
  x: number;
  y: number;
  width: number;
  height: number;
  angle: number;
}

/** One line, read in both directions (a sheet may lie upside down). */
function readLine(line: Float32Array): LineCode[] {
  if (line.length < 90) return [];
  const got = codesOnLine(edgesOf(line));
  if (got.length) return got;
  const back = codesOnLine(edgesOf(Float32Array.from(line).reverse()));
  return back.map((c) => ({ ...c, from: line.length - 1 - c.to, to: line.length - 1 - c.from }));
}

/** How far the bars reach to both sides of the line they were read on. */
function heightOf({ data, width, height, step }: Picture, x: number, y: number, length: number, rad: number) {
  const pick = step === 4 ? 1 : 0;
  const N = 64;
  const profile = (off: number): number[] | null => {
    const out: number[] = [];
    for (let i = 0; i < N; i++) {
      const along = ((i + 0.5) / N - 0.5) * length * 0.96;
      const px = Math.round(x + along * Math.cos(rad) - off * Math.sin(rad));
      const py = Math.round(y + along * Math.sin(rad) + off * Math.cos(rad));
      if (px < 0 || py < 0 || px >= width || py >= height) return null;
      out.push(data[(py * width + px) * step + pick]);
    }
    const mean = out.reduce((a, b) => a + b, 0) / N;
    return out.map((v) => v - mean);
  };
  const own = profile(0);
  if (!own) return { up: 0, down: 0 };
  const same = (off: number) => {
    const p = profile(off);
    if (!p) return false;
    let ab = 0;
    let aa = 0;
    let bb = 0;
    for (let i = 0; i < N; i++) {
      ab += own[i] * p[i];
      aa += own[i] * own[i];
      bb += p[i] * p[i];
    }
    return ab > 0.5 * Math.sqrt(aa * bb) && bb > 0.1 * aa;
  };
  const by = Math.max(1, Math.round(length / 160));
  const reach = (dir: 1 | -1) => {
    let far = 0;
    for (let off = by; off <= length * 0.6; off += by) {
      // One bad line (a scratch, noise) does not end the bars.
      if (!same(dir * off) && !same(dir * (off + by))) break;
      far = off;
    }
    return far;
  };
  return { up: reach(-1), down: reach(1) };
}

/**
 * The barcodes at the aim line through `aim`: tried in the direction of the bars
 * there and a little to both sides. A number counts when two lines agree on it.
 */
export function readLines(pic: Picture, aim: { x: number; y: number }): Bar[] {
  const base = barsAt(pic, aim.x, aim.y, pic.width * 0.14) ?? 0;
  const by = Math.max(2, Math.round(pic.width / 220));
  const seen = new Map<string, { text: string; x: number; y: number; length: number; rad: number; votes: number }>();
  for (const turn of [0, -1.5, 1.5, -3.5, 3.5]) {
    const rad = ((base + turn) * Math.PI) / 180;
    const flat = Math.abs(Math.cos(rad)) >= Math.abs(Math.sin(rad));
    const slope = flat ? Math.tan(rad) : 1 / Math.tan(rad);
    // On the line first, then beside it: the line may lie between two rows.
    for (const off of [0, -by, by, -2 * by, 2 * by, -4 * by, 4 * by]) {
      if (Math.abs(off) > 2 * by && seen.size) break;
      const x = flat ? aim.x : aim.x + off;
      const y = flat ? aim.y + off : aim.y;
      for (const c of readLine(lineThrough(pic, x, y, base + turn))) {
        const old = seen.get(c.text);
        if (old) {
          old.votes++;
          continue;
        }
        const mid = (c.from + c.to) / 2;
        seen.set(c.text, {
          text: c.text,
          x: flat ? mid : x + (mid - y) * slope,
          y: flat ? y + (mid - x) * slope : mid,
          length: Math.abs(c.to - c.from) * Math.hypot(1, slope),
          rad,
          votes: 1,
        });
      }
    }
    const good = [...seen.values()].filter((b) => b.votes >= 2);
    if (!good.length) continue;
    return good.map(({ text, x, y, length, rad: r }) => {
      const { up, down } = heightOf(pic, x, y, length, r);
      const mid = (down - up) / 2;
      return { text, x: x - mid * Math.sin(r), y: y + mid * Math.cos(r), width: length, height: up + down, angle: (r * 180) / Math.PI };
    });
  }
  return [];
}
