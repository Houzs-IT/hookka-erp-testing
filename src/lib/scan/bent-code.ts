// A sticker on creased plastic film is not flat: the squares of its QR run in
// waves, and a reader that expects a flat code picks the wrong ones (owner
// 2026-12-27: beds and headboards are wrapped in plastic). This one starts at the
// three corner marks and feels its way from square to square, so its grid follows
// the creases; the small marks inside the code tell it when it slipped by one.
//
// A reflection on the film hides part of the code. It moves with the hand, so the
// squares of several pictures are added up until the code can be read.

import type { Picture } from "./find-code";
import { alignmentMarks, readSquares } from "./qr-squares";

interface Point {
  x: number;
  y: number;
}
/** A place in the picture and the way to the next square, to the right (a, b) and down (c, d). */
interface Spot extends Point {
  a: number;
  b: number;
  c: number;
  d: number;
}
interface Mark extends Point {
  square: number;
  hits: number;
}
/** The squares of a code: above 0 = dark, below 0 = light, near 0 = cannot tell. */
export interface Squares {
  size: number;
  dark: Float32Array;
  /** Share of the timing line that alternates as it must: 1 = the grid fits. */
  fits: number;
  corners: [Point, Point, Point, Point];
}

// Small patches close together follow a sharp fold best: on 192 drawn stickers with
// folds and reflections 165 were read from one picture; 7 x 7 squares, 3 apart: 155.
const REACH = 2; // a patch is 5 x 5 squares
const STRIDE = 2; // squares between two patches

/** Light and dark made even: 1 = dark, -1 = light, whatever the shadow. */
function even({ data, width: w, height: h, step }: Picture, radius: number) {
  const pick = step === 4 ? 1 : 0;
  const n = w * h;
  const grey = new Float32Array(n);
  for (let i = 0, j = pick; i < n; i++, j += step) grey[i] = data[j];
  const mean = boxMean(grey, w, h, radius);
  const off = new Float32Array(n);
  for (let i = 0; i < n; i++) off[i] = Math.abs(grey[i] - mean[i]);
  const spread = boxMean(off, w, h, radius);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = (mean[i] - grey[i]) / (spread[i] + 5);
    out[i] = v > 1 ? 1 : v < -1 ? -1 : v;
  }
  return out;
}

function boxMean(from: Float32Array, w: number, h: number, radius: number) {
  const r = Math.max(1, Math.round(radius));
  const side = new Float32Array(from.length);
  const out = new Float32Array(from.length);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    for (let x = 0; x < Math.min(w, r); x++) sum += from[row + x];
    for (let x = 0; x < w; x++) {
      if (x + r < w) sum += from[row + x + r];
      if (x - r - 1 >= 0) sum -= from[row + x - r - 1];
      side[row + x] = sum / (Math.min(w - 1, x + r) - Math.max(0, x - r) + 1);
    }
  }
  const sums = new Float32Array(w);
  for (let y = 0; y < Math.min(h, r); y++) for (let x = 0; x < w; x++) sums[x] += side[y * w + x];
  for (let y = 0; y < h; y++) {
    const count = Math.min(h - 1, y + r) - Math.max(0, y - r) + 1;
    const add = y + r < h ? (y + r) * w : -1;
    const drop = y - r - 1 >= 0 ? (y - r - 1) * w : -1;
    for (let x = 0; x < w; x++) {
      if (add >= 0) sums[x] += side[add + x];
      if (drop >= 0) sums[x] -= side[drop + x];
      out[y * w + x] = sums[x] / count;
    }
  }
  return out;
}

/** Runs like those of a corner mark (1:1:3:1:1). A crease may squeeze one side: each half has its own scale. */
const likeMark = (c: number[]) => {
  const left = (c[0] + c[1]) / 2;
  const right = (c[3] + c[4]) / 2;
  const one = (c[0] + c[1] + c[2] + c[3] + c[4]) / 7;
  if (one < 1.8 || left > right * 2.4 || right > left * 2.4) return 0;
  const loose = 0.6;
  return Math.abs(c[0] - c[1]) < 2 * loose * left && Math.abs(c[3] - c[4]) < 2 * loose * right && Math.abs(c[2] - 1.5 * (left + right)) < 1.5 * loose * (left + right)
    ? one
    : 0;
};

/** The square corner marks (dark ring, light ring, dark middle), best first. */
function findMarks(ink: Float32Array, w: number, h: number): Mark[] {
  const marks: Mark[] = [];
  // Runs of dark-light-dark-light-dark through (x, y), along x or y.
  const across = (x: number, y: number, along: 1 | 0) => {
    const at = (t: number) => {
      const px = along ? x + t : x;
      const py = along ? y : y + t;
      return px < 0 || py < 0 || px >= w || py >= h ? null : ink[py * w + px] > 0;
    };
    if (!at(0)) return null;
    const c = [0, 0, 1, 0, 0];
    let ends = [0, 0];
    for (const way of [-1, 1] as const) {
      let t = way;
      for (const [slot, dark] of [[2, true], [2 + way, false], [2 + 2 * way, true]] as const) {
        while (at(t) === dark) {
          c[slot]++;
          t += way;
        }
      }
      ends = way < 0 ? [t, 0] : [ends[0], t];
    }
    const one = likeMark(c);
    // The middle of the inner square, which creases move least.
    const left = -(ends[0] + 1) - c[0] - c[1];
    return one ? { one, middle: (along ? x : y) - left + (c[2] - 1) / 2 } : null;
  };
  for (let y = 2; y < h - 2; y += 2) {
    const row = y * w;
    const c = [0, 0, 0, 0, 0];
    let dark = false;
    for (let x = 0; x < w; x++) {
      const now = ink[row + x] > 0;
      if (now === dark) {
        c[4]++;
        continue;
      }
      if (dark && likeMark(c)) {
        const cx = Math.round(x - c[4] - c[3] - c[2] / 2);
        const v = across(cx, y, 0);
        const u = v && across(cx, Math.round(v.middle), 1);
        if (u && v && u.one < v.one * 1.9 && v.one < u.one * 1.9) {
          const square = (u.one + v.one) / 2;
          const known = marks.find((m) => Math.hypot(m.x - u.middle, m.y - v.middle) < m.square * 2);
          if (known) {
            known.x += (u.middle - known.x) / (known.hits + 1);
            known.y += (v.middle - known.y) / (known.hits + 1);
            known.square += (square - known.square) / (known.hits + 1);
            known.hits++;
          } else marks.push({ x: u.middle, y: v.middle, square, hits: 1 });
        }
      }
      c.shift();
      c.push(1);
      dark = now;
    }
  }
  return marks.sort((p, q) => q.hits / q.square - p.hits / p.square).slice(0, 9);
}

/** Three marks that stand like the corners of a QR: [corner, right of it, below it]. */
function corners(marks: Mark[]): [Mark, Mark, Mark][] {
  const sets: { score: number; set: [Mark, Mark, Mark] }[] = [];
  for (const o of marks) {
    for (const p of marks) {
      for (const q of marks) {
        if (o === p || o === q || p === q) continue;
        const ux = p.x - o.x;
        const uy = p.y - o.y;
        const vx = q.x - o.x;
        const vy = q.y - o.y;
        if (ux * vy - uy * vx <= 0) continue; // the other way round, or a mirror
        const u = Math.hypot(ux, uy);
        const v = Math.hypot(vx, vy);
        const slant = Math.abs(ux * vx + uy * vy) / (u * v || 1);
        const uneven = Math.abs(Math.log(u / v));
        const sizes = [o.square, p.square, q.square];
        const spread = Math.log(Math.max(...sizes) / Math.min(...sizes));
        const squares = (u + v) / 2 / ((sizes[0] + sizes[1] + sizes[2]) / 3);
        if (slant > 0.45 || uneven > 0.45 || spread > 0.7 || squares < 11 || squares > 110) continue;
        sets.push({ score: slant + uneven + spread * 0.6 - Math.min(4, o.hits + p.hits + q.hits) * 0.02, set: [o, p, q] });
      }
    }
  }
  return sets.sort((p, q) => p.score - q.score).slice(0, 2).map((s) => s.set);
}

/** A mark as a drawing: 1 = dark, -1 = light, with how much each square counts. */
interface Drawing {
  reach: number;
  dark: number[];
  weight: number[];
  total: number;
}
function drawing(reach: number, light: number, border: number): Drawing {
  const dark: number[] = [];
  const weight: number[] = [];
  for (let j = -reach; j <= reach; j++) {
    for (let i = -reach; i <= reach; i++) {
      const far = Math.max(Math.abs(i), Math.abs(j));
      dark.push(far === light || far === light + 2 ? -1 : 1);
      // The light border beside a corner mark counts less: it may be covered.
      weight.push(far === light + 2 ? border : 1);
    }
  }
  return { reach, dark, weight, total: weight.reduce((p, q) => p + q, 0) };
}
const CORNER = drawing(4, 2, 0.4);
const SMALL_MARK = drawing(2, 1, 1);

function reader(ink: Float32Array, w: number, h: number, square: number) {
  const soft = boxMean(ink, w, h, square * 0.3);
  /** Dark or light at a place between the pixels. */
  const at = (x: number, y: number) => {
    if (x < 0 || y < 0 || x > w - 2 || y > h - 2) return 0;
    const x0 = x | 0;
    const y0 = y | 0;
    const fx = x - x0;
    const fy = y - y0;
    const i = y0 * w + x0;
    return (soft[i] * (1 - fx) + soft[i + 1] * fx) * (1 - fy) + (soft[i + w] * (1 - fx) + soft[i + w + 1] * fx) * fy;
  };
  /** How well a drawing lies on this spot: 1 = every square as drawn. */
  const agrees = (p: Spot, d: Drawing) => {
    let sum = 0;
    let k = 0;
    for (let j = -d.reach; j <= d.reach; j++) {
      for (let i = -d.reach; i <= d.reach; i++, k++) sum += d.weight[k] * d.dark[k] * at(p.x + p.a * i + p.c * j, p.y + p.b * i + p.d * j);
    }
    return sum / d.total;
  };
  /** Move, turn and stretch the drawing until it fits best. */
  const settle = (s: Spot, d: Drawing): { spot: Spot; good: number } => {
    const best = { ...s };
    let good = agrees(best, d);
    const keys = ["x", "y", "a", "b", "c", "d"] as const;
    for (let size = 0.4; size > 0.04; size /= 2) {
      for (let again = 0; again < 3; again++) {
        let better = false;
        for (const key of keys) {
          for (const way of [-1, 1]) {
            const was = best[key];
            best[key] = was + way * size * square * (key === "x" || key === "y" ? 1 : 0.25);
            const value = agrees(best, d);
            if (value > good + 0.001) {
              good = value;
              better = true;
            } else best[key] = was;
          }
        }
        if (!better) break;
      }
    }
    return { spot: best, good };
  };
  /** How clearly a patch around this spot falls into dark and light squares. */
  const clear = (s: Spot, right: number, down: number) => {
    const x = s.x + s.a * right + s.c * down;
    const y = s.y + s.b * right + s.d * down;
    let sum = 0;
    for (let j = -REACH; j <= REACH; j++) {
      for (let i = -REACH; i <= REACH; i++) {
        const v = at(x + s.a * i + s.c * j, y + s.b * i + s.d * j);
        sum += v < 0 ? -v : v;
      }
    }
    return sum / (2 * REACH + 1) ** 2;
  };
  /** How many squares it is from one corner mark to the next: count them, a crease shortens the way. */
  const count = (from: Spot, to: Spot, right: boolean): number => {
    // One and a half squares further in: the timing line is then inside the patch.
    const inner = (s: Spot): Spot => (right ? { ...s, x: s.x + 1.5 * s.c, y: s.y + 1.5 * s.d } : { ...s, x: s.x + 1.5 * s.a, y: s.y + 1.5 * s.b });
    const end = inner(to);
    let s = inner(from);
    let way = 0;
    for (let done = 0; done < 180; done += STRIDE) {
      const ux = right ? s.a : s.c;
      const uy = right ? s.b : s.d;
      const rest = ((end.x - s.x) * ux + (end.y - s.y) * uy) / (ux * ux + uy * uy);
      way ||= rest < 0 ? -1 : 1;
      if (rest * way < 2.5) return done + rest * way;
      const next = { ...s, x: s.x + way * STRIDE * ux, y: s.y + way * STRIDE * uy };
      let good = clear(next, 0, 0);
      let i0 = 0;
      let j0 = 0;
      for (const by of [0.2, 0.1]) {
        const i1 = i0;
        const j1 = j0;
        const wide = by > 0.15 ? 2 : 1;
        for (let j = -wide; j <= wide; j++) {
          for (let i = -wide; i <= wide; i++) {
            const value = clear(next, i1 + i * by, j1 + j * by) - 0.01 * (i * i + j * j);
            if (value > good) {
              good = value;
              i0 = i1 + i * by;
              j0 = j1 + j * by;
            }
          }
        }
      }
      const x = next.x + next.a * i0 + next.c * j0;
      const y = next.y + next.b * i0 + next.d * j0;
      const share = good < 0.28 ? 0 : 0.5;
      const dx = ((x - s.x) / (way * STRIDE) - ux) * share;
      const dy = ((y - s.y) / (way * STRIDE) - uy) * share;
      s = right ? { ...next, x, y, a: ux + dx, b: uy + dy } : { ...next, x, y, c: ux + dx, d: uy + dy };
    }
    return 0;
  };
  return { at, agrees, settle, clear, count };
}

/** A spot whose square is known: u to the right, v down, in squares from the corner. */
interface Anchor {
  spot: Spot;
  u: number;
  v: number;
}
/** Where a square should be, from the spots around it. */
function expected(near: readonly { spot: Spot; dx: number; dy: number; t: number }[]): Spot {
  const out: Spot = { x: 0, y: 0, a: 0, b: 0, c: 0, d: 0 };
  let sum = 0;
  for (const { spot: s, dx, dy, t } of near) {
    sum += t;
    out.x += t * (s.x + s.a * dx + s.c * dy);
    out.y += t * (s.y + s.b * dx + s.d * dy);
    out.a += t * s.a;
    out.b += t * s.b;
    out.c += t * s.c;
    out.d += t * s.d;
  }
  out.x /= sum;
  out.y /= sum;
  out.a /= sum;
  out.b /= sum;
  out.c /= sum;
  out.d /= sum;
  return out;
}

/** The small marks inside the code: each one found keeps the grid from slipping by a square. */
function smallMarks(look: ReturnType<typeof reader>, size: number, corner: Anchor[]): Anchor[] {
  const known = [...corner];
  const left = alignmentMarks(size).map(([x, y]) => ({ u: x + 0.5, v: y + 0.5 }));
  while (left.length) {
    // The one nearest to what is known comes next.
    const far = (m: { u: number; v: number }) => Math.min(...known.map((a) => Math.hypot(a.u - m.u, a.v - m.v)));
    left.sort((p, q) => far(q) - far(p));
    const m = left.pop()!;
    const away = far(m);
    const guess = expected(known.map((a) => ({ spot: a.spot, dx: m.u - a.u, dy: m.v - a.v, t: 1 / (1 + Math.hypot(m.u - a.u, m.v - a.v) ** 3) })));
    const wide = Math.min(5, 1 + away * 0.18);
    let best: Spot | null = null;
    let most = 0.42;
    for (let j = -wide; j <= wide; j += 0.5) {
      for (let i = -wide; i <= wide; i += 0.5) {
        const spot = { ...guess, x: guess.x + guess.a * i + guess.c * j, y: guess.y + guess.b * i + guess.d * j };
        const good = look.agrees(spot, SMALL_MARK) - 0.012 * Math.hypot(i, j);
        if (good > most) {
          most = good;
          best = spot;
        }
      }
    }
    if (!best) continue;
    const { spot, good } = look.settle(best, SMALL_MARK);
    if (good > 0.62) known.push({ spot, u: m.u, v: m.v });
  }
  return known;
}

/** From patch to patch, the clearest neighbour first, so a crease is followed and a reflection walked around. */
function follow(look: ReturnType<typeof reader>, size: number, anchors: Anchor[]): Squares {
  const last = Math.round((size - 7) / STRIDE);
  const cols = last + 1;
  // Patches stand on whole squares, or they would pull the grid between two.
  const line = Array.from({ length: cols }, (_, k) => 3.5 + Math.round((k * (size - 7)) / last));
  const spots: (Spot | null)[] = new Array(cols * cols).fill(null);
  const trust = new Float32Array(cols * cols);
  const wait = new Float32Array(cols * cols); // how good the known neighbours are
  let open = cols * cols;
  const place = (k: number, spot: Spot, good: number) => {
    open--;
    spots[k] = spot;
    trust[k] = good;
    const c = k % cols;
    const r = (k - c) / cols;
    for (let y = Math.max(0, r - 1); y <= Math.min(last, r + 1); y++) {
      for (let x = Math.max(0, c - 1); x <= Math.min(last, c + 1); x++) {
        const m = y * cols + x;
        if (!spots[m]) wait[m] += good * (x === c || y === r ? 1 : 0.5);
      }
    }
  };
  for (const { spot: s, u, v } of anchors) {
    // The patch nearest to the mark, at most one and a half squares away.
    let c = 0;
    let r = 0;
    for (let k = 1; k < cols; k++) {
      if (Math.abs(line[k] - u) < Math.abs(line[c] - u)) c = k;
      if (Math.abs(line[k] - v) < Math.abs(line[r] - v)) r = k;
    }
    const k = r * cols + c;
    const dx = line[c] - u;
    const dy = line[r] - v;
    if (!spots[k]) place(k, { ...s, x: s.x + s.a * dx + s.c * dy, y: s.y + s.b * dx + s.d * dy }, 1);
  }
  while (open > 0) {
    let k = -1;
    let most = 0;
    for (let m = 0; m < wait.length; m++) {
      if (!spots[m] && wait[m] > most) {
        most = wait[m];
        k = m;
      }
    }
    if (k < 0) break;
    const c = k % cols;
    const r = (k - c) / cols;
    const near: { spot: Spot; dx: number; dy: number; t: number }[] = [];
    let sum = 0;
    for (let y = Math.max(0, r - 2); y <= Math.min(last, r + 2); y++) {
      for (let x = Math.max(0, c - 2); x <= Math.min(last, c + 2); x++) {
        const spot = spots[y * cols + x];
        if (!spot) continue;
        const dx = line[c] - line[x];
        const dy = line[r] - line[y];
        const t = (trust[y * cols + x] + 0.02) / (dx * dx + dy * dy);
        sum += t;
        near.push({ spot, dx, dy, t });
      }
    }
    const guess = expected(near);
    let right = 0;
    let down = 0;
    let good = look.clear(guess, 0, 0);
    const start = good;
    for (const by of [0.16, 0.08]) {
      const r0 = right;
      const d0 = down;
      const wide = by > 0.1 ? 2 : 1;
      for (let j = -wide; j <= wide; j++) {
        for (let i = -wide; i <= wide; i++) {
          if (!i && !j) continue;
          const value = look.clear(guess, r0 + i * by, d0 + j * by) - 0.012 * (i * i + j * j) * (by > 0.1 ? 1 : 0.2);
          if (value > good) {
            good = value;
            right = r0 + i * by;
            down = d0 + j * by;
          }
        }
      }
    }
    // Too pale to tell: go on straight, and let others decide first.
    const pale = good < 0.28;
    const found: Spot = pale ? guess : { ...guess, x: guess.x + guess.a * right + guess.c * down, y: guess.y + guess.b * right + guess.d * down };
    // The steps to its neighbours say how the grid turns and stretches here.
    if (!pale) {
      for (const { spot: s, dx, dy, t } of near) {
        const share = (0.7 * t) / sum / (dx * dx + dy * dy);
        const ex = found.x - s.x - ((found.a + s.a) / 2) * dx - ((found.c + s.c) / 2) * dy;
        const ey = found.y - s.y - ((found.b + s.b) / 2) * dx - ((found.d + s.d) / 2) * dy;
        found.a += share * ex * dx * 2;
        found.c += share * ex * dy * 2;
        found.b += share * ey * dx * 2;
        found.d += share * ey * dy * 2;
      }
    }
    place(k, found, pale ? 0.03 : Math.max(0.05, (good + start) / 2 - 0.15));
  }

  const cell = (u: number) => {
    let k = 0;
    while (k < last - 1 && u >= line[k + 1]) k++;
    return k;
  };
  const spotAt = (u: number, v: number): Point => {
    const c = cell(u);
    const r = cell(v);
    let x = 0;
    let y = 0;
    const fx = (u - line[c]) / (line[c + 1] - line[c]);
    const fy = (v - line[r]) / (line[r + 1] - line[r]);
    for (const [i, j, t] of [[0, 0, (1 - fx) * (1 - fy)], [1, 0, fx * (1 - fy)], [0, 1, (1 - fx) * fy], [1, 1, fx * fy]] as const) {
      const s = spots[(r + j) * cols + c + i];
      if (!s) continue;
      x += t * s.x;
      y += t * s.y;
    }
    return { x, y };
  };
  const dark = new Float32Array(size * size);
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const p = spotAt(i + 0.5, j + 0.5);
      dark[j * size + i] = look.at(p.x, p.y);
    }
  }
  let right = 0;
  for (let i = 8; i < size - 8; i++) {
    const want = i % 2 ? -1 : 1;
    if (dark[6 * size + i] * want > 0) right++;
    if (dark[i * size + 6] * want > 0) right++;
  }
  return { size, dark, fits: right / (2 * (size - 16)), corners: [spotAt(0, 0), spotAt(size, 0), spotAt(size, size), spotAt(0, size)] };
}

/**
 * Reads the QR in this picture, however creased. `code` = its width in pixels,
 * about. Without a text the squares still count: see createMemory.
 */
export function readBent(pic: Picture, code: number): { text: string | null; squares: Squares } | null {
  const { width: w, height: h } = pic;
  const ink = even(pic, Math.max(6, code / 12));
  let best: Squares | null = null;
  for (const [o, p, q] of corners(findMarks(ink, w, h))) {
    const look = reader(ink, w, h, (o.square + p.square + q.square) / 3);
    const wide = Math.hypot(p.x - o.x, p.y - o.y);
    const high = Math.hypot(q.x - o.x, q.y - o.y);
    const spots = [o, p, q].map((m) =>
      look.settle({ x: m.x, y: m.y, a: ((p.x - o.x) / wide) * m.square, b: ((p.y - o.y) / wide) * m.square, c: ((q.x - o.x) / high) * m.square, d: ((q.y - o.y) / high) * m.square }, CORNER),
    );
    if (spots.some((s) => s.good < 0.25)) continue;
    const [a, b, c] = spots.map((s) => s.spot);
    // Four ways to count; a code has 21, 25, 29 ... squares.
    const votes = new Map<number, number>();
    for (const n of [look.count(a, b, true), look.count(b, a, true), look.count(a, c, false), look.count(c, a, false)]) {
      const size = 17 + 4 * Math.round((n + 7 - 17) / 4);
      if (size >= 21 && size <= 97) votes.set(size, (votes.get(size) ?? 0) + 1 - 0.3 * Math.abs(n + 7 - size));
    }
    for (const [size] of [...votes].sort((x, y) => y[1] - x[1]).slice(0, 2)) {
      const far = size - 3.5;
      const known = smallMarks(look, size, [{ spot: a, u: 3.5, v: 3.5 }, { spot: b, u: far, v: 3.5 }, { spot: c, u: 3.5, v: far }]);
      const squares = follow(look, size, known);
      const text = squares.fits > 0.7 ? readSquares(squares.dark, size) : null;
      if (text) return { text, squares };
      if (!best || squares.fits > best.fits) best = squares;
    }
  }
  return best && best.fits > 0.75 ? { text: null, squares: best } : null;
}

/** Adds up the squares of one code over several pictures. */
export function createMemory() {
  let size = 0;
  let sum: Float32Array | null = null;
  let pictures = 0;
  return {
    /** null = nothing to add yet: this is the first picture of the code. */
    add(got: Squares): Pick<Squares, "size" | "dark"> | null {
      if (sum && size === got.size) {
        let same = 0;
        let all = 0;
        for (let i = 0; i < sum.length; i++) {
          same += Math.sign(sum[i]) * got.dark[i];
          all += Math.abs(got.dark[i]);
        }
        // Two different codes agree in half of their squares.
        if (same > all * 0.35) {
          pictures++;
          for (let i = 0; i < sum.length; i++) sum[i] = sum[i] * 0.9 + got.dark[i];
          return { size, dark: sum };
        }
      }
      size = got.size;
      sum = Float32Array.from(got.dark);
      pictures = 1;
      return null;
    },
    pictures: () => pictures,
    clear() {
      sum = null;
      pictures = 0;
    },
  };
}
