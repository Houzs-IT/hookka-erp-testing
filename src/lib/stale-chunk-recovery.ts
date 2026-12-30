/** A download counts as stopped when no byte came for this long, however long it takes in all. */
const QUIET_LIMIT_MS = 10_000;

/** Reads a file to its end: fetch() is content with the headers. False = it broke off or stopped. */
export async function arrivesWhole(res: Response): Promise<boolean> {
  const reader = res.body?.getReader();
  if (!reader) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    for (;;) {
      const quiet = new Promise<never>((_, stop) => {
        // eslint-disable-next-line no-restricted-syntax -- plain module; cleared with every piece that comes
        timer = setTimeout(() => stop(new Error("no byte came")), QUIET_LIMIT_MS);
      });
      const part = await Promise.race([reader.read(), quiet]);
      clearTimeout(timer);
      if (part.done) return true;
    }
  } catch {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
    return false;
  }
}

/**
 * In the seconds of a release the host can answer "not found" for a file that is
 * there a moment later, and let the browser remember that for hours: a reload then
 * shows the same broken page again (BUG-2026-12-29-144953). Every build file this page
 * asked for is looked at; one that is remembered as missing is fetched anew.
 * Returns the paths that still do not arrive whole; last those not finished in 8 s,
 * which can be slow only.
 */
export async function refetchMissingFiles(): Promise<string[]> {
  const gone: string[] = [];
  const unfinished = new Set<string>();
  try {
    const urls = new Set<string>();
    document.querySelectorAll<HTMLElement>("script[src],link[href]").forEach((el) => {
      urls.add((el as HTMLScriptElement).src || (el as HTMLLinkElement).href);
    });
    performance.getEntriesByType("resource").forEach((e) => urls.add(e.name));
    const files = [...urls].filter((u) => u.startsWith(`${location.origin}/assets/`));
    const arrives = async (u: string, init?: RequestInit): Promise<boolean> => {
      try {
        const res = await fetch(u, init);
        return res.ok && !/text\/html/i.test(res.headers.get("content-type") ?? "") && (await arrivesWhole(res));
      } catch {
        return false;
      }
    };
    const look = files.map(async (u) => {
      const path = new URL(u).pathname;
      unfinished.add(path);
      if (!(await arrives(u)) && !(await arrives(u, { cache: "reload" }))) gone.push(path);
      unfinished.delete(path);
    });
    // eslint-disable-next-line no-restricted-syntax -- a weak signal must not hold the reload back
    await Promise.race([Promise.allSettled(look), new Promise((r) => setTimeout(r, 8_000))]);
  } catch {
    /* best-effort — fall through to the reload */
  }
  return [...gone, ...unfinished];
}

// Stale-chunk recovery — nuke the service worker + all Cache Storage so a forced
// reload re-fetches everything fresh from the network.
//
// Why: when a stale-chunk / failed dynamic import is detected, the code running
// in the tab no longer matches what the service worker / HTTP cache is serving.
// A plain reload can just re-serve the SAME stale app shell (a cached index.html
// pointing at chunk hashes that were purged by a newer deploy) → the app paints
// WHITE and never recovers. This bit an installed PWA after several rapid
// redeploys on 2026-06-27. Unregistering the SW and clearing Cache Storage first
// guarantees the next load comes straight from the network with the current
// build, then the app re-registers a fresh SW on boot. Best-effort throughout —
// any failure still falls through to the caller's reload.
//
// `keepFiles` leaves the /assets/ files that sw.js keeps: a file is right for
// its name, so they are not what was stale, and on a weak signal the reload
// then needs only the page and the files that are really new. The last try
// removes them too, in case one of them is damaged.
export async function purgeServiceWorkerAndCaches(keepFiles = false): Promise<void> {
  try {
    if ("serviceWorker" in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
  } catch {
    /* best-effort — fall through to the reload */
  }
  try {
    if (typeof caches !== "undefined") {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => !(keepFiles && k === "hookka-assets")).map((k) => caches.delete(k)));
    }
  } catch {
    /* best-effort — fall through to the reload */
  }
}
