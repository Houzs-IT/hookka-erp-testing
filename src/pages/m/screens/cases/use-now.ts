// A clock that keeps ticking, so "days open" / "status days" do not freeze at the moment a screen mounted
// (a case list left open overnight used to keep showing yesterday's ages). useInterval is the repo's visibility-aware
// timer; the focus / visibility listeners re-read straight away when the app comes back (phones suspend timers).
import { useEffect, useState } from "react";
import { useInterval } from "@/lib/scheduler";

export function useNow(intervalMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useInterval(() => setNow(Date.now()), intervalMs);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const onVisible = () => { if (document.visibilityState === "visible") tick(); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", tick);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", tick);
    };
  }, []);
  return now;
}
