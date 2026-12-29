// From the squares of a QR to its text (ISO 18004). Used for codes that were
// picked up square by square (bent-code.ts): a square that a reflection hides is
// "cannot tell", not "light", and a code can lose twice as many squares when the
// reader knows which ones are missing.

/** Error correction words per block, and number of blocks, for size 1..20. */
const WORDS = {
  L: [7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28],
  M: [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26],
  Q: [13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30],
  H: [17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28],
};
const BLOCKS = {
  L: [1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8],
  M: [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16],
  Q: [1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20],
  H: [1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25],
};
const LEVELS = ["M", "L", "H", "Q"] as const; // in the order of their two bits
const BIGGEST = 20;

/** Where the small alignment marks stand in a code of this many squares. */
export function alignmentPlaces(size: number): number[] {
  const version = (size - 17) / 4;
  if (version < 2) return [];
  const count = Math.floor(version / 7) + 2;
  const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
  const places = [6];
  for (let at = size - 7; places.length < count; at -= step) places.splice(1, 0, at);
  return places;
}
/** The middles of the alignment marks: every pair of places, without the three corners. */
export function alignmentMarks(size: number): [number, number][] {
  const p = alignmentPlaces(size);
  const last = p.length - 1;
  const out: [number, number][] = [];
  p.forEach((y, j) =>
    p.forEach((x, i) => {
      if (!((i === 0 && j === 0) || (i === last && j === 0) || (i === 0 && j === last))) out.push([x, y]);
    }),
  );
  return out;
}

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = EXP[i + 255] = x;
  LOG[x] = i;
  x = x & 128 ? (x << 1) ^ 0x11d : x << 1;
}
const mul = (a: number, b: number) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

/** Reed-Solomon: puts the words right, `gone` = places that are not known. false = too many wrong. */
export function repairWords(words: Uint8Array, spare: number, gone: readonly number[] = []): boolean {
  const n = words.length;
  const signs = new Uint8Array(spare);
  const check = () => {
    let bad = false;
    for (let i = 0; i < spare; i++) {
      let v = 0;
      for (let j = 0; j < n; j++) v = mul(v, EXP[i]) ^ words[j];
      signs[i] = v;
      if (v) bad = true;
    }
    return !bad;
  };
  if (check()) return true;
  if (gone.length > spare) return false;
  let where = new Uint8Array(spare + 1);
  where[0] = 1;
  gone.forEach((at, k) => {
    for (let i = k + 1; i > 0; i--) where[i] ^= mul(where[i - 1], EXP[n - 1 - at]);
  });
  let before = where.slice();
  let long = gone.length;
  for (let k = gone.length; k < spare; k++) {
    let off = 0;
    for (let i = 0; i <= k; i++) off ^= mul(where[i], signs[k - i]);
    before.copyWithin(1, 0);
    before[0] = 0;
    if (!off) continue;
    const next = where.map((v, i) => v ^ mul(before[i], off));
    if (2 * long <= k + gone.length) {
      before = where.map((v) => (v ? EXP[LOG[v] + 255 - LOG[off]] : 0));
      long = k + gone.length + 1 - long;
    }
    where = next;
  }
  let degree = spare;
  while (degree && !where[degree]) degree--;
  if (degree !== long || 2 * (long - gone.length) + gone.length > spare) return false;
  const value = new Uint8Array(spare);
  for (let i = 0; i < spare; i++) for (let j = 0; j <= i; j++) value[i] ^= mul(where[j], signs[i - j]);
  let found = 0;
  for (let at = 0; at < n; at++) {
    const back = (255 - (n - 1 - at)) % 255;
    let zero = 0;
    let slope = 0;
    for (let i = degree; i >= 0; i--) {
      const v = where[i] ? EXP[(LOG[where[i]] + back * i) % 255] : 0;
      zero ^= v;
      if (i % 2) slope ^= v; // times x: the same factor as below
    }
    if (zero) continue;
    found++;
    let size = 0;
    for (let i = 0; i < spare; i++) if (value[i]) size ^= EXP[(LOG[value[i]] + back * i) % 255];
    if (!slope) return false;
    if (size) words[at] ^= EXP[(LOG[size] + 255 - LOG[slope]) % 255];
  }
  return found === degree && check();
}

const MASKS: ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** Level and mask, from both copies: the one of the 32 that agrees best. */
function formatOf(dark: ArrayLike<number>, size: number): { level: (typeof LEVELS)[number]; mask: number } | null {
  const sum = new Float32Array(15);
  const at = (x: number, y: number) => dark[y * size + x];
  for (let i = 0; i < 15; i++) {
    const [x1, y1] = i < 6 ? [8, i] : i < 8 ? [8, i + 1] : i === 8 ? [7, 8] : [14 - i, 8];
    const [x2, y2] = i < 8 ? [size - 1 - i, 8] : [8, size - 15 + i];
    sum[i] = at(x1, y1) + at(x2, y2);
  }
  let best = 0;
  let next = 0;
  let which = -1;
  for (let data = 0; data < 32; data++) {
    let rest = data;
    for (let i = 0; i < 10; i++) rest = (rest << 1) ^ ((rest >> 9) * 0x537);
    const bits = ((data << 10) | rest) ^ 0x5412;
    let agree = 0;
    for (let i = 0; i < 15; i++) agree += (bits >> i) & 1 ? sum[i] : -sum[i];
    if (agree > best) {
      next = best;
      best = agree;
      which = data;
    } else if (agree > next) next = agree;
  }
  return which < 0 || best - next < 1 ? null : { level: LEVELS[which >> 3], mask: which & 7 };
}

function textOf(words: Uint8Array, version: number): string | null {
  let at = 0;
  const total = words.length * 8;
  const take = (n: number) => {
    let v = 0;
    for (let i = 0; i < n; i++, at++) v = (v << 1) | (at < total ? (words[at >> 3] >> (7 - (at & 7))) & 1 : 0);
    return v;
  };
  const wide = version < 10 ? 0 : version < 27 ? 1 : 2;
  const CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";
  const bytes: number[] = [];
  const say = (s: string) => {
    for (let i = 0; i < s.length; i++) bytes.push(s.charCodeAt(i));
  };
  while (total - at >= 4) {
    const mode = take(4);
    if (mode === 0) break;
    if (mode === 1) {
      let n = take([10, 12, 14][wide]);
      if (at + (n * 10) / 3 > total + 2) return null;
      for (; n >= 3; n -= 3) say(String(take(10)).padStart(3, "0"));
      if (n === 2) say(String(take(7)).padStart(2, "0"));
      if (n === 1) say(String(take(4)));
    } else if (mode === 2) {
      let n = take([9, 11, 13][wide]);
      if (at + n * 5.5 > total + 2) return null;
      for (; n >= 2; n -= 2) {
        const v = take(11);
        say((CHARS[Math.floor(v / 45)] ?? "?") + CHARS[v % 45]);
      }
      if (n) say(CHARS[take(6)] ?? "?");
    } else if (mode === 4) {
      const n = take([8, 16, 16][wide]);
      if (at + n * 8 > total) return null;
      for (let i = 0; i < n; i++) bytes.push(take(8));
    } else if (mode === 7) {
      const first = take(8);
      if (first & 128) take(first & 64 ? 16 : 8);
    } else return null; // Japanese letters and joined codes: none of ours
  }
  // What follows the text is a fixed filling: anything else = put right wrongly.
  at = Math.ceil(at / 8) * 8;
  for (let fill = 0xec; at + 8 <= total; fill ^= 0xec ^ 0x11) if (take(8) !== fill) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes));
  } catch {
    return String.fromCharCode(...bytes);
  }
}

/** `dark`: size x size values, above 0 = dark, below 0 = light, near 0 = cannot tell. */
export function readSquares(dark: ArrayLike<number>, size: number): string | null {
  const version = (size - 17) / 4;
  if (!Number.isInteger(version) || version < 1 || version > BIGGEST) return null;
  const format = formatOf(dark, size);
  if (!format) return null;
  const marks = alignmentMarks(size);
  const fixed = (x: number, y: number) =>
    (x < 9 && y < 9) || (x >= size - 8 && y < 9) || (x < 9 && y >= size - 8) || x === 6 || y === 6 ||
    (version >= 7 && ((x >= size - 11 && y < 6) || (y >= size - 11 && x < 6))) ||
    marks.some(([mx, my]) => Math.abs(x - mx) <= 2 && Math.abs(y - my) <= 2);
  const mask = MASKS[format.mask];
  const words: number[] = [];
  const doubt: number[] = []; // 0 = no idea, 1 = clear
  let word = 0;
  let clear = 1;
  let bits = 0;
  for (let right = size - 1, up = true; right > 0; right -= 2, up = !up) {
    if (right === 6) right = 5;
    for (let k = 0; k < size; k++) {
      const y = up ? size - 1 - k : k;
      for (const x of [right, right - 1]) {
        if (fixed(x, y)) continue;
        const v = dark[y * size + x];
        word = (word << 1) | (v > 0 !== mask(x, y) ? 1 : 0);
        clear = Math.min(clear, Math.abs(v));
        if (++bits % 8 === 0) {
          words.push(word);
          doubt.push(clear);
          word = 0;
          clear = 1;
        }
      }
    }
  }
  const blocks = BLOCKS[format.level][version - 1];
  const spare = WORDS[format.level][version - 1];
  const total = words.length;
  const short = Math.floor(total / blocks);
  const longer = total % blocks; // the last ones hold one data word more
  const list = Array.from({ length: blocks }, (_, b) => {
    const data = short - spare + (b >= blocks - longer ? 1 : 0);
    return { data, words: new Uint8Array(data + spare), doubt: new Float32Array(data + spare) };
  });
  let k = 0;
  for (let i = 0; i <= short - spare; i++) for (const b of list) if (i < b.data) { b.words[i] = words[k]; b.doubt[i] = doubt[k++]; }
  for (let i = 0; i < spare; i++) for (const b of list) { b.words[b.data + i] = words[k]; b.doubt[b.data + i] = doubt[k++]; }

  const out: number[] = [];
  for (const b of list) {
    const order = Array.from(b.doubt.keys()).sort((p, q) => b.doubt[p] - b.doubt[q]);
    let done: Uint8Array | null = null;
    // First as read; then with the least clear words taken as missing, more and more.
    for (const share of [0, 0.3, 0.55, 0.75, 0.9]) {
      const gone = order.slice(0, Math.floor(spare * share)).filter((i) => b.doubt[i] < 0.5);
      if (share && !gone.length) break;
      const copy = b.words.slice();
      if (repairWords(copy, spare, gone)) {
        done = copy;
        break;
      }
    }
    if (!done) return null;
    for (let i = 0; i < b.data; i++) out.push(done[i]);
  }
  return textOf(Uint8Array.from(out), version) || null;
}
