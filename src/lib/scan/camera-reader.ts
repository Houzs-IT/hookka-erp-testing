// Reads the live camera picture. An Android phone has its own quick reader; it
// gives up on creased plastic and on some phones it is missing or broken
// (Huawei). The own readers (reader.ts) take over there, and on every iPhone.

import { loadUnasked } from "../reload-hold";
import { retryingLoad } from "../retrying-load";
import { pickAimed, type Seen } from "./aim";
import { createOwnReader, searchIn, type Helpers, type Look, type Source } from "./reader";

/** All our prints are one of these two. */
const FORMATS = ["qr_code", "code_128"];
/** Nothing read for this long although something is there: the own readers help. */
const HUNGRY_MS = 900;
/** A phone reader that does not answer in this time is broken. */
const NATIVE_MS = 2500;

// jsQR for flat stickers, ZXing as the spare. Both are only fetched where needed.
const helpers: Helpers = { readQr: null, spare: null };
export const loadReadQr = retryingLoad(async () => {
  helpers.readQr = (await loadUnasked(() => import("jsqr"))).default;
});
export const loadSpare = retryingLoad(async () => {
  const zx = await loadUnasked(() => import("@zxing/library"));
  const reader = new zx.MultiFormatReader();
  reader.setHints(
    new Map<number, unknown>([
      [zx.DecodeHintType.POSSIBLE_FORMATS, [zx.BarcodeFormat.QR_CODE, zx.BarcodeFormat.CODE_128]],
      [zx.DecodeHintType.TRY_HARDER, true],
    ]) as Map<typeof zx.DecodeHintType.TRY_HARDER, unknown>,
  );
  helpers.spare = (data, width, height) => {
    const grey = new Uint8ClampedArray(width * height);
    for (let i = 0, j = 0; j < grey.length; i += 4, j++) grey[j] = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
    try {
      return reader.decodeWithState(new zx.BinaryBitmap(new zx.HybridBinarizer(new zx.RGBLuminanceSource(grey, width, height)))).getText();
    } catch {
      return null; // nothing in this picture
    }
  };
});

/** Any part of a picture, through one canvas that only grows. */
export function pixelsOf(picture: CanvasImageSource, width: number, height: number, canvas: HTMLCanvasElement): Source {
  return {
    width,
    height,
    part(x, y, w, h, scale) {
      const wide = Math.max(1, Math.round(w * scale));
      const high = Math.max(1, Math.round(h * scale));
      if (canvas.width < wide) canvas.width = wide;
      if (canvas.height < high) canvas.height = high;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return null;
      try {
        ctx.drawImage(picture, x, y, w, h, 0, 0, wide, high);
        return { data: ctx.getImageData(0, 0, wide, high).data, width: wide, height: high, step: 4 };
      } catch {
        return null; // the camera was closed in between
      }
    },
  };
}

/** What the phone's reader found, as our own codes. */
export function seenBy({ rawValue, format, boundingBox: b, cornerPoints }: DetectedBarcode): Seen | null {
  if (!rawValue) return null;
  const kind = format === "qr_code" ? "qr" : "bar";
  if (cornerPoints?.length === 4) {
    const [p, q, r, s] = cornerPoints;
    return {
      text: rawValue,
      kind,
      x: (p.x + q.x + r.x + s.x) / 4,
      y: (p.y + q.y + r.y + s.y) / 4,
      width: Math.hypot(q.x - p.x, q.y - p.y),
      height: Math.hypot(s.x - p.x, s.y - p.y),
      angle: (Math.atan2(q.y - p.y, q.x - p.x) * 180) / Math.PI,
    };
  }
  if (!b) return null;
  return { text: rawValue, kind, x: b.x + b.width / 2, y: b.y + b.height / 2, width: b.width, height: b.height, angle: 0 };
}

async function openNative(): Promise<{ detector: BarcodeDetectorLike; bars: boolean } | null> {
  const Detector = typeof window === "undefined" ? undefined : window.BarcodeDetector;
  if (!Detector) return null;
  try {
    const have = (await Detector.getSupportedFormats?.()) ?? FORMATS;
    const formats = FORMATS.filter((f) => have.includes(f));
    return formats.length ? { detector: new Detector({ formats }), bars: formats.includes("code_128") } : null;
  } catch {
    return null;
  }
}

const inTime = <T,>(answer: Promise<T>, ms: number): Promise<T> =>
  new Promise((done, fail) => {
    // eslint-disable-next-line no-restricted-syntax -- a limit on one answer, cleared when it comes
    const limit = setTimeout(() => fail(new Error("no answer")), ms);
    answer.then(done, fail).finally(() => clearTimeout(limit));
  });

export function createCameraReader(video: HTMLVideoElement) {
  const own = createOwnReader(helpers);
  const canvas = document.createElement("canvas");
  let native: Awaited<ReturnType<typeof openNative>> = null;
  const ready = openNative().then((got) => {
    native = got;
    if (!got) void loadReadQr();
  });
  let misses = 0;
  let ownUntil = 0; // the own readers rest until then, so the phone's reader keeps its turn

  function lookSelf(aim: { x: number; y: number }, waited: number): Look {
    if (!helpers.readQr) void loadReadQr();
    if (waited > 3000) void loadSpare();
    return own.look(pixelsOf(video, video.videoWidth, video.videoHeight, canvas), aim);
  }

  return {
    /** The phone reads by itself: the next picture may come sooner. */
    isNative: () => !!native,
    /** `waited` = for how long something has been there without being read. */
    async look(aim: { x: number; y: number }, waited: number): Promise<Look> {
      await ready;
      if (!native) return lookSelf(aim, waited);
      let codes: Seen[] = [];
      try {
        codes = (await inTime(native.detector.detect(video), NATIVE_MS)).flatMap((c) => seenBy(c) ?? []);
      } catch {
        native = null;
        return lookSelf(aim, waited);
      }
      if (codes.length) misses = 0;
      else misses++;
      const now = performance.now();
      const help = !native.bars || waited > HUNGRY_MS;
      if (help && now > ownUntil) {
        const mine = lookSelf(aim, waited);
        // A slow phone: the own readers get a third of the time at most.
        ownUntil = performance.now() + (performance.now() - now) * 2;
        return { ...mine, codes: [...codes, ...mine.codes] };
      }
      if (codes.length || misses % 4 !== 1) return { codes };
      return { ...searchIn(pixelsOf(video, video.videoWidth, video.videoHeight, canvas), aim), codes };
    },
    forget: own.forget,
  };
}
export type CameraReader = ReturnType<typeof createCameraReader>;

/** A photo of a sticker or a sheet: the code nearest to its middle, or null. */
export async function readPhoto(photo: Blob): Promise<string | null> {
  const url = URL.createObjectURL(photo);
  try {
    const picture = new Image();
    picture.src = url;
    await picture.decode();
    const size = { width: picture.naturalWidth, height: picture.naturalHeight };
    const middle = { x: size.width / 2, y: size.height / 2 };
    const pick = (codes: Seen[]) => (pickAimed(codes, middle)?.code ?? codes[0])?.text;

    const native = await openNative();
    const quick = native && (await inTime(native.detector.detect(picture), NATIVE_MS).catch(() => []));
    const text = quick && pick(quick.flatMap((c) => seenBy(c) ?? []));
    if (text) return text;

    await Promise.all([loadReadQr(), loadSpare()]);
    const src = pixelsOf(picture, size.width, size.height, document.createElement("canvas"));
    const aim = searchIn(src, middle).found ?? middle;
    const own = createOwnReader(helpers);
    // Every look tries another way (reader.ts); after these all of them had their turn.
    for (let i = 0; i < 12; i++) {
      const got = pick(own.look(src, aim).codes);
      if (got) return got;
      // eslint-disable-next-line no-restricted-syntax -- lets the page draw between two looks
      await new Promise((done) => setTimeout(done));
    }
    const whole = src.part(0, 0, size.width, size.height, Math.min(1, 1600 / Math.max(size.width, size.height)));
    return (whole && helpers.spare?.(whole.data, whole.width, whole.height)) || null;
  } finally {
    URL.revokeObjectURL(url);
  }
}
