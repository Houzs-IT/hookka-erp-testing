// "Today" for a screen that stays open. Working the day out once (module constant,
// useState, useMemo with []) kept yesterday's last day after midnight: the Next
// button stayed off and the new month was not offered (BUG-2027-01-02-172139).
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { todayYmdMY } from "./utils";

const LOOK_EVERY_MS = 30_000;
const listeners = new Set<() => void>();
let seen = "";
let timer: number | undefined;

/** Hidden pages wait: they look again the moment they are back in front. */
function look(): void {
  if (document.hidden) return;
  const now = todayYmdMY();
  if (now === seen) return;
  seen = now;
  for (const tell of [...listeners]) tell();
}

function subscribe(tell: () => void): () => void {
  if (listeners.size === 0) {
    seen = todayYmdMY();
    // A clock look, not one long wait to midnight: a computer that slept wakes up with that wait unfinished.
    // eslint-disable-next-line no-restricted-syntax -- one timer for the whole page, outside React; cleared when nobody listens
    timer = window.setInterval(look, LOOK_EVERY_MS);
    document.addEventListener("visibilitychange", look);
    window.addEventListener("focus", look);
    window.addEventListener("pageshow", look);
  }
  listeners.add(tell);
  return () => {
    listeners.delete(tell);
    if (listeners.size > 0) return;
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", look);
    window.removeEventListener("focus", look);
    window.removeEventListener("pageshow", look);
  };
}

/** Today in Malaysia (YYYY-MM-DD). The screen redraws when the day turns. */
export function useTodayMY(): string {
  return useSyncExternalStore(subscribe, todayYmdMY, todayYmdMY);
}

/** Runs `fn` when the Malaysia day turns while the screen is open. */
export function useOnNewDay(fn: (was: string, now: string) => void): void {
  const today = useTodayMY();
  const last = useRef(today);
  const latest = useRef(fn);
  useEffect(() => {
    latest.current = fn;
  }, [fn]);
  useEffect(() => {
    const was = last.current;
    if (was === today) return;
    last.current = today;
    latest.current(was, today);
  }, [today]);
}

/**
 * The month a report shows (YYYY-MM). On this month it moves on with the calendar;
 * another month stays as picked. Only for reports that are read: under a form the
 * month must not change while somebody types.
 */
export function useMonthChoice(first?: string): [string, (month: string) => void] {
  const thisMonth = useTodayMY().slice(0, 7);
  const [picked, setPicked] = useState<string | null>(first && first !== thisMonth ? first : null);
  const pick = useCallback((month: string) => setPicked(month === todayYmdMY().slice(0, 7) ? null : month), []);
  return [picked ?? thisMonth, pick];
}
