// How long one scan takes, for the health page: from the code read to its card,
// Complete to its answer, and both together. The worker's own reading time is not
// counted. (The camera's times are in lib/scan/use-scan-camera.ts.)
import { reportPerf } from "@/lib/fe-rum";

export function createScanClock(report: typeof reportPerf = reportPerf, now = () => performance.now()) {
  let hitAt = 0;
  let lookupMs = 0;
  let tapAt = 0;
  return {
    /** The camera read a sticker. */
    hit() {
      hitAt = now();
    },
    /** Its card is on the screen. */
    card() {
      if (!hitAt) return;
      lookupMs = now() - hitAt;
      hitAt = 0;
      report("scan_lookup_ms", lookupMs);
    },
    /** Complete was tapped. */
    tap() {
      tapAt = now();
    },
    answered() {
      report("scan_post_ms", now() - tapAt);
    },
    /** The green tick. */
    done() {
      if (!lookupMs || !tapAt) return;
      report("scan_total_ms", lookupMs + now() - tapAt);
      lookupMs = 0;
    },
  };
}

/** One thing to do in a moment, until something else is done first. */
export function createLater() {
  let timer = 0;
  const clear = () => clearTimeout(timer);
  return {
    clear,
    in(ms: number, then: () => void) {
      clear();
      // eslint-disable-next-line no-restricted-syntax -- one-shot pause after a Complete, cleared by the next action
      timer = window.setTimeout(then, ms);
    },
  };
}

/** Every look-up on the page gets a turn. After Cancel, or when another one has
 *  started, `mine()` is false and its late answer is dropped. */
export function createTurns() {
  let turn = 0;
  return {
    start() {
      const it = ++turn;
      return () => it === turn;
    },
    drop() {
      turn++;
    },
  };
}
