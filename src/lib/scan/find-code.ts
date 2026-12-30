// Where in the picture is the code? A QR or a barcode is the part where light and
// dark change most often. Knowing its place, size and direction lets the camera
// focus on it and zoom to it, and lets the readers look only there.

/** Brightness values: one byte per pixel (step 1) or RGBA (step 4, green is used). */
export interface Picture {
  data: ArrayLike<number>;
  width: number;
  height: number;
  step: 1 | 4;
}

export interface Found {
  /** Middle and size, in pixels of the picture. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** "bar" = the changes all run in one direction. */
  kind: "qr" | "bar";
  /** Direction across the bars in degrees; 0 = the barcode lies level. */
  angle: number;
  /** Does it reach the edge of the picture? */
  cut: boolean;
  /** How much of the box is filled: a code fills it, a line of text or a scratch does not. */
  full: number;
}

const CELLS = 56; // cells on the short side
const ONE_WAY = 0.62; // above it a place holds bars, below it a QR or text

/** The code nearest to `aim` (default: the middle), or null. */
export function findCode({ data, width, height, step }: Picture, aim = { x: width / 2, y: height / 2 }): Found | null {
  const cell = Math.max(5, Math.floor(Math.min(width, height) / CELLS));
  const cols = Math.floor(width / cell);
  const rows = Math.floor(height / cell);
  if (cols < 8 || rows < 8) return null;
  const every = Math.max(1, Math.round(cell / 6)); // about 6 x 6 looks per cell
  const pick = step === 4 ? 1 : 0;
  const down = width * step;
  const n = cols * rows;
  const raw = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      let xx = 0;
      let yy = 0;
      let xy = 0;
      let looks = 0;
      const x1 = Math.min(width - 2, (c + 1) * cell);
      const y1 = Math.min(height - 2, (r + 1) * cell);
      for (let y = r * cell; y < y1; y += every) {
        for (let x = c * cell; x < x1; x += every) {
          const i = y * down + x * step + pick;
          const v = data[i];
          const gx = data[i + step] + data[i + 2 * step] - 2 * v;
          const gy = data[i + down] + data[i + 2 * down] - 2 * v;
          xx += gx * gx;
          yy += gy * gy;
          xy += gx * gy;
          looks++;
        }
      }
      const k = r * cols + c;
      raw[0][k] = xx / (looks || 1);
      raw[1][k] = yy / (looks || 1);
      raw[2][k] = xy / (looks || 1);
    }
  }
  // Each cell with its neighbours: one edge alone always points one way.
  const [xx, yy, xy] = raw.map((from) => {
    const out = new Float32Array(n);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        let sum = 0;
        let count = 0;
        for (let y = Math.max(0, r - 1); y <= Math.min(rows - 1, r + 1); y++) {
          for (let x = Math.max(0, c - 1); x <= Math.min(cols - 1, c + 1); x++) {
            sum += from[y * cols + x];
            count++;
          }
        }
        out[r * cols + c] = sum / count;
      }
    }
    return out;
  });
  const energy = Float32Array.from({ length: n }, (_, k) => raw[0][k] + raw[1][k]);
  const strong = Float32Array.from(energy).sort()[Math.max(0, n - 1 - Math.round(n * 0.01))];
  if (strong < 120) return null; // plain paper, or far too dark
  const need = strong * 0.2;
  const oneWay = (k: number) => Math.hypot(xx[k] - yy[k], 2 * xy[k]) / (xx[k] + yy[k] + 1);
  const turn = (k: number) => Math.atan2(2 * xy[k], xx[k] - yy[k]); // twice the angle
  // 0 = quiet, 1 = bars, 2 = changes in both directions
  const what = Uint8Array.from({ length: n }, (_, k) => (energy[k] < need ? 0 : oneWay(k) > ONE_WAY ? 1 : 2));

  const seen = new Uint8Array(n);
  let best: { cells: number[]; bars: boolean } | null = null;
  let bestScore = 0;
  const ax = aim.x / cell;
  const ay = aim.y / cell;
  for (let k0 = 0; k0 < n; k0++) {
    if (!what[k0] || seen[k0]) continue;
    const bars = what[k0] === 1;
    const cells: number[] = [];
    const stack = [k0];
    seen[k0] = 1;
    let near = Infinity;
    while (stack.length) {
      const k = stack.pop()!;
      cells.push(k);
      const c = k % cols;
      const r = (k - c) / cols;
      near = Math.min(near, Math.hypot(c + 0.5 - ax, r + 0.5 - ay) / cols);
      const join = (m: number) => {
        if (seen[m] || what[m] !== what[k0]) return;
        // Bars of one code run in one direction; table lines and text do not.
        if (bars && Math.cos(turn(m) - turn(k)) < 0.8) return;
        seen[m] = 1;
        stack.push(m);
      };
      if (c > 0) join(k - 1);
      if (c < cols - 1) join(k + 1);
      if (r > 0) join(k - cols);
      if (r < rows - 1) join(k + cols);
    }
    if (cells.length < 8) continue;
    const score = Math.sqrt(cells.length) / (0.1 + near);
    if (score > bestScore) {
      bestScore = score;
      best = { cells, bars };
    }
  }
  if (!best) return null;

  let a = 0;
  let b = 0;
  const cs: number[] = [];
  const rs: number[] = [];
  for (const k of best.cells) {
    a += raw[0][k] - raw[1][k];
    b += 2 * raw[2][k];
    cs.push(k % cols);
    rs.push((k - (k % cols)) / cols);
  }
  cs.sort((p, q) => p - q);
  rs.sort((p, q) => p - q);
  const at = (list: number[], share: number) => list[Math.min(list.length - 1, Math.floor(list.length * share))];
  const left = at(cs, 0.01);
  const right = at(cs, 0.99);
  const first = at(rs, 0.01);
  const last = at(rs, 0.99);
  return {
    x: ((left + right + 1) / 2) * cell,
    y: ((first + last + 1) / 2) * cell,
    width: (right - left + 1) * cell,
    height: (last - first + 1) * cell,
    kind: best.bars ? "bar" : "qr",
    angle: (0.5 * Math.atan2(b, a) * 180) / Math.PI,
    cut: left === 0 || right === cols - 1 || first === 0 || last === rows - 1,
    full: best.cells.length / ((right - left + 1) * (last - first + 1)),
  };
}

/** Is this surely the shape of a code? Asked before the camera zooms to it. */
export function isCodeShape({ width, height, kind, full, angle }: Found): boolean {
  const sides = width / height;
  if (kind === "qr") return full > 0.55 && sides > 0.65 && sides < 1.5;
  const long = Math.abs(angle) > 45 ? 1 / sides : sides;
  return full > 0.5 && long > 1.3;
}

/** How many pixels a change from dark to light takes at `place`: 2-3 = sharp. 0 = cannot tell. */
export function softness({ data, width, height, step }: Picture, place: { x: number; y: number; width: number }): number {
  const pick = step === 4 ? 1 : 0;
  const x0 = Math.max(1, Math.round(place.x - place.width / 2));
  const x1 = Math.min(width - 2, Math.round(place.x + place.width / 2));
  let total = 0;
  let count = 0;
  for (let k = -2; k <= 2; k++) {
    const y = Math.round(place.y + (k * place.width) / 14);
    if (y < 0 || y >= height || x1 - x0 < 16) continue;
    let lo = 255;
    let hi = 0;
    let steep = 0;
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * step + pick;
      lo = Math.min(lo, data[i]);
      hi = Math.max(hi, data[i]);
      steep = Math.max(steep, Math.abs(data[i + step] - data[i - step]) / 2);
    }
    if (hi - lo < 25 || steep < 1) continue;
    total += (hi - lo) / steep;
    count++;
  }
  return count ? total / count : 0;
}
