// Which code does the worker mean? A sticker alone in the picture is clear. A
// printed schedule shows six to eight barcodes at once: only the one under the
// line in the middle counts, and only when the phone rests on it, so a row that
// the line crosses on the way is never taken (owner 2026-12-27).

/** A code that was read, with its place in the picture. */
export interface Seen {
  text: string;
  kind: "qr" | "bar";
  x: number;
  y: number;
  width: number;
  height: number;
  /** Degrees; 0 = level. */
  angle: number;
}

/** How long the line rests on one barcode before it counts. */
export const HOLD_MS = 400;
/** Pictures in between that could not be read do not start the wait again. */
const GAP_MS = 300;
/** A slow phone looks less often: the wait then lasts over this many of its pictures, at most SLOW_MS. */
const GAP_LOOKS = 2.5;
const SLOW_MS = 2000;
/** A creased QR is read now and then only, and no other one lies right beside it. */
const QR_GAP_MS = 900;

/** Distance of the aim from the middle line of a code, and along it, in pixels. */
function offAxis(c: Seen, aim: { x: number; y: number }) {
  const rad = (c.angle * Math.PI) / 180;
  const dx = aim.x - c.x;
  const dy = aim.y - c.y;
  return {
    along: Math.abs(dx * Math.cos(rad) + dy * Math.sin(rad)),
    aside: Math.abs(dy * Math.cos(rad) - dx * Math.sin(rad)),
  };
}

/**
 * The one code the phone points at, or null. A barcode: the one the aim line
 * runs through. A QR: the nearest one, unless the line lies on a barcode.
 * `sure` = a QR in the middle of the picture: it counts without a wait.
 */
export function pickAimed(codes: readonly Seen[], aim: { x: number; y: number }): { code: Seen; sure: boolean } | null {
  let bar: Seen | null = null;
  let barOff = Infinity;
  let qr: Seen | null = null;
  let qrOff = Infinity;
  for (const c of codes) {
    if (!c.text) continue;
    const { along, aside } = offAxis(c, aim);
    if (c.kind === "bar") {
      // Some phones report a flat box: a bar code is at least a fifth as high as it is long.
      const half = Math.max(c.height, c.width * 0.2) / 2;
      if (aside <= half * 1.3 && along <= c.width && aside + along < barOff) {
        bar = c;
        barOff = aside + along;
      }
    } else if (Math.max(along, aside) < qrOff) {
      qr = c;
      qrOff = Math.max(along, aside);
    }
  }
  const sure = !!qr && qrOff <= Math.max(qr.width, qr.height) * 0.6;
  if (qr && (!bar || sure)) return { code: qr, sure };
  return bar && { code: bar, sure: false };
}

/** The wait on one code. `see` gives 0..1; 1 = it counts now. */
export function createHold() {
  let text = "";
  let since = 0;
  let last = -Infinity;
  let reads = 0;
  let lookedAt = -Infinity;
  let pace = 0; // time from one look to the next
  let isQr = false; // the code waited on
  let need = HOLD_MS;
  return {
    /**
     * `code` = what lies under the aim now, "" = nothing could be read. `wait` =
     * how long it has to rest, `still` = how long the phone has already rested on
     * something here: then one reading is enough.
     */
    see(code: string, now: number, { wait = HOLD_MS, qr = false, still = 0 } = {}): number {
      const step = now - lookedAt;
      lookedAt = now;
      if (step < SLOW_MS) pace = step;
      const gap = Math.max(isQr ? QR_GAP_MS : GAP_MS, Math.min(SLOW_MS, pace * GAP_LOOKS));
      if (!code) {
        if (now - last > gap) text = "";
        return text ? Math.min(0.99, (last - since) / (need || 1)) : 0;
      }
      if (code !== text || now - last > gap) {
        text = code;
        since = now;
        reads = 0;
      }
      last = now;
      isQr = qr;
      need = wait;
      reads++;
      if (!wait) return 1;
      const rested = Math.max(now - since, still);
      // Twice at least: one reading alone may come from a passing row.
      return reads < 2 && still < wait ? Math.min(0.99, rested / wait) : Math.min(1, rested / wait);
    },
    /** What the line lies on now. */
    text: () => text,
    clear() {
      text = "";
      reads = 0;
    },
  };
}
