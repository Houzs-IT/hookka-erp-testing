// What one camera session remembers between frames. Outside the component: the
// decode loop only asks.
export function createHitGate(startedAt: number) {
  let lastHitAt = startedAt;
  let firstFrameAt = 0;
  let lastRaw = "";
  let lastRawAt = 0;
  let busy = false;
  return {
    /** True on the first frame that is decoded. */
    firstFrame(now: number): boolean {
      if (firstFrameAt) return false;
      firstFrameAt = now;
      return true;
    },
    /** First decoded frame to now; 0 before it. */
    decodeMs: (now: number) => (firstFrameAt ? now - firstFrameAt : 0),
    /** Time since the last sticker was taken. */
    idleMs: (now: number) => now - lastHitAt,
    /** "Scan many": the sticker still in view is one scan, one lookup at a time. */
    takeNext(data: string, now: number): boolean {
      const same = data === lastRaw && now - lastRawAt < 2000;
      if (same) lastRawAt = now;
      if (same || busy) return false;
      lastRaw = data;
      lastRawAt = now;
      busy = true;
      return true;
    },
    taken(now: number) {
      lastHitAt = now;
    },
    release(now: number) {
      busy = false;
      lastRawAt = now;
    },
  };
}

type Seen = { rawValue?: string; boundingBox?: { x: number; y: number; width: number; height: number } };

/** Several stickers in the picture: the one the phone points at. */
export function nearestToCentre(codes: readonly Seen[], width: number, height: number): string {
  let best = { value: "", off: Infinity };
  for (const { rawValue, boundingBox: b } of codes) {
    if (!rawValue) continue;
    const off = b ? Math.hypot(b.x + b.width / 2 - width / 2, b.y + b.height / 2 - height / 2) : 0;
    if (off < best.off) best = { value: rawValue, off };
  }
  return best.value;
}

/** A lazy import that may fail on weak WiFi: one try at a time, a short pause after a failure. */
export function retryingLoad(load: () => Promise<void>, pauseMs = 1500, clock: () => number = Date.now) {
  let running: Promise<void> | null = null;
  let done = false;
  let failedAt = -Infinity;
  return (): Promise<void> => {
    if (done) return Promise.resolve();
    if (!running && clock() - failedAt < pauseMs) return Promise.resolve();
    running ??= load().then(
      () => {
        done = true;
      },
      () => {
        failedAt = clock();
        running = null;
      },
    );
    return running;
  };
}
