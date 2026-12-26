// A dashboard tab that was opened stays in the page behind the others
// (pages/dashboards/KeepAlive.tsx). When it comes back on screen, a read older
// than five minutes is made again behind the figures already shown.
//
// The signal is a small bus in context, not a value: a value would redraw every
// card of the tab on every hop, and most hops need no read at all.
import { createContext, useContext, useEffect, useRef, useState } from "react";

/** A kept tab's figures older than this are read again when it is shown. */
export const SHOWN_AGAIN_MAX_AGE_MS = 5 * 60 * 1000;

export type ShownBus = {
  on: (cb: () => void) => () => void;
  /** Called by KeepAlive: is the tab on screen? Coming back from hidden tells the listeners. */
  show: (active: boolean) => void;
  isHidden: () => boolean;
};

export function createShownBus(): ShownBus {
  let hidden = false;
  const listeners = new Set<() => void>();
  return {
    on(cb) {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
    show(active) {
      const back = active && hidden;
      hidden = !active;
      if (back) for (const cb of [...listeners]) cb();
    },
    isHidden: () => hidden,
  };
}

/** Null outside a kept tab: nothing there is ever "shown again". */
export const ShownAgainContext = createContext<ShownBus | null>(null);

/** Runs `cb` each time the kept tab holding this component comes back on screen. Returns that tab's bus. */
export function useOnShownAgain(cb: () => void): ShownBus | null {
  const bus = useContext(ShownAgainContext);
  const latest = useRef(cb);
  useEffect(() => {
    latest.current = cb;
  }, [cb]);
  useEffect(() => bus?.on(() => latest.current()), [bus]);
  return bus;
}

/**
 * For a read made in an effect instead of through useCachedJson: a number that
 * goes up when the tab is shown again and the read for `key` is too old. Put it
 * in the effect's deps and leave the old answer on screen until the new one lands.
 */
export function useShownAgainTick(key: string): number {
  const [tick, setTick] = useState(0);
  const readAt = useRef(0);
  useEffect(() => {
    readAt.current = Date.now();
  }, [key, tick]);
  useOnShownAgain(() => {
    if (Date.now() - readAt.current > SHOWN_AGAIN_MAX_AGE_MS) setTick((t) => t + 1);
  });
  return tick;
}
