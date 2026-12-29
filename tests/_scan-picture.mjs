// Pictures of our printed codes as a phone takes them: paper in millimetres, seen
// tilted, a little soft, noisy and unevenly lit. Everything is invented.
import QRCode from "qrcode";
import zxing from "@zxing/library";

// Off the default: Node 22 does not list this CommonJS package's names one by one.
const { Code128Reader } = zxing;

export function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Bars and gaps of a number, in modules (Code 128, two digits a sign), as we print it. */
function barsOf(digits) {
  const signs = [105, ...digits.match(/../g).map(Number)];
  const check = signs.reduce((sum, v, i) => sum + v * Math.max(1, i), 0) % 103;
  return [...signs, check, 106].flatMap((v) => [...Code128Reader.CODE_PATTERNS[v]]);
}

/** The Production Schedule: one barcode a row, a table line and text beside it. */
export function sheet(codes, { module = 0.3275, high = 8.2, pitch = 10.2 } = {}) {
  const rows = codes.map((code, i) => {
    const edges = [0];
    for (const w of barsOf(code)) edges.push(edges.at(-1) + w * module);
    return { edges, y: (i - (codes.length - 1) / 2) * pitch };
  });
  const width = rows[0].edges.at(-1);
  const ink = (x, y) => {
    if (Math.abs(Math.abs(x) - width / 2 - 1.7) < 0.13) return 1; // the table's lines
    for (const r of rows) {
      if (Math.abs(y - r.y - pitch / 2) < 0.1) return 1;
      if (Math.abs(y - r.y) > high / 2) continue;
      const at = x + width / 2;
      if (at >= 0 && at < width) return r.edges.findIndex((e) => e > at) % 2;
      if (x > width / 2 + 3 && Math.abs(y - r.y) < 1.1) return (Math.floor(x * 2.6) * 7919 + Math.floor((y + 50) * 2.9) * 104729) % 5 < 2 ? 1 : 0;
    }
    return 0;
  };
  return { ink, rowAt: (i) => rows[i].y };
}

/** A sticker with a QR of `size` millimetres. */
export function sticker(text, size) {
  const { data, size: n } = QRCode.create(text, { errorCorrectionLevel: "Q" }).modules;
  const m = size / (n + 4);
  const ink = (x, y) => {
    const cx = Math.floor(x / m + n / 2);
    const cy = Math.floor(y / m + n / 2);
    return cx >= 0 && cy >= 0 && cx < n && cy < n && data[cy * n + cx] ? 1 : 0;
  };
  return { ink };
}

/** Creased film: the paper goes up and down in folds and the phone sees it from the side. */
export function creased(paper, { high = 2, lean = 30, wide = 26, turn = 0.6 } = {}) {
  const side = Math.tan((lean * Math.PI) / 180);
  const fold = (x, y) => high * Math.sin(((x * Math.cos(turn) + y * Math.sin(turn)) * 2 * Math.PI) / wide);
  return { ink: (x, y) => paper.ink(x + fold(x, y) * side, y + fold(x, y) * side * 0.4) };
}

function soften(gray, w, h, r) {
  const pass = (src, dst, step, n, other, across) => {
    for (let o = 0; o < other; o++) {
      let sum = 0;
      const at = (i) => src[o * across + Math.min(n - 1, Math.max(0, i)) * step];
      for (let i = -r; i <= r; i++) sum += at(i);
      for (let i = 0; i < n; i++) {
        dst[o * across + i * step] = sum / (2 * r + 1);
        sum += at(i + r + 1) - at(i - r);
      }
    }
  };
  const half = new Float32Array(gray.length);
  pass(gray, half, 1, w, h, w);
  pass(half, gray, w, h, w, 1);
}

/**
 * One picture. `fine` = pixels a millimetre; `x`, `y` = the place of the paper in
 * the middle of the picture. Answers what the reader asks for: any part, any size.
 */
export function photo(paper, { fine = 7, w = 900, h = 700, x = 0, y = 0, tilt = 0, soft = 1, noise = 5, light = 1, seed = 1 } = {}) {
  const r = random(seed);
  const [cos, sin] = [Math.cos((tilt * Math.PI) / 180), Math.sin((tilt * Math.PI) / 180)];
  const seen = new Float32Array(w * h);
  for (let py = 0; py < h; py++) {
    for (let px = 0; px < w; px++) {
      let ink = 0;
      for (const [a, b] of [[0.25, 0.25], [0.75, 0.75], [0.25, 0.75], [0.75, 0.25]]) {
        const u = (px + a - w / 2) / fine;
        const v = (py + b - h / 2) / fine;
        ink += paper.ink(u * cos + v * sin + x, v * cos - u * sin + y);
      }
      seen[py * w + px] = 1 - ink * 0.215;
    }
  }
  if (soft) soften(seen, w, h, soft);
  const gray = new Uint8ClampedArray(w * h);
  for (let i = 0; i < gray.length; i++) gray[i] = seen[i] * light * (190 + 25 * Math.sin((i % w) / 260)) + 12 + (r() + r() - 1) * noise * 2;

  return {
    width: w,
    height: h,
    part(left, top, pw, ph, scale) {
      const x0 = Math.round(left);
      const y0 = Math.round(top);
      const width = Math.round(Math.min(w - x0, pw) * scale);
      const height = Math.round(Math.min(h - y0, ph) * scale);
      if (width < 8 || height < 8) return null;
      const data = new Uint8ClampedArray(width * height * 4).fill(255);
      const n = Math.max(1, Math.round(1 / scale));
      for (let q = 0; q < height; q++) {
        for (let p = 0; p < width; p++) {
          let sum = 0;
          for (let b = 0; b < n; b++) {
            for (let a = 0; a < n; a++) sum += gray[Math.min(h - 1, y0 + Math.floor(q / scale) + b) * w + Math.min(w - 1, x0 + Math.floor(p / scale) + a)];
          }
          data.fill(sum / (n * n), (q * width + p) * 4, (q * width + p) * 4 + 3);
        }
      }
      return { data, width, height, step: 4 };
    },
  };
}
