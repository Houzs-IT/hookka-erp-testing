// ---------------------------------------------------------------------------
// A read that got no answer from our program is asked again.
//
// For about a minute after a release Cloudflare moves requests from the old
// server program to the new one, and drops some of them: the reply is an empty
// 500 (seen on 27 Dec 2026 five seconds after a release; seven at once on one
// page half an hour before). Our own errors always carry JSON, so an error
// without it never came from our program and the next try works.
//
// Reads only. A save is never sent twice by itself: it may have been done.
// ---------------------------------------------------------------------------

const WAITS_MS = [400, 1500];
/** A slow failure is a server in trouble, not a release: more questions would not help it. */
const QUICK_MS = 5_000;

/** 502, 503 and 504 mean busy: cached-fetch.ts asks those again, more gently. */
const dropped = (r: Response) => r.status === 500 && !/json/i.test(r.headers.get("content-type") ?? "");

/** `onDropped` hears of every reply that was thrown away, so the health page can still count it. */
export async function askRead(ask: () => Promise<Response>, onDropped: (status: number, ms: number) => void = () => {}): Promise<Response> {
  for (const wait of WAITS_MS) {
    const t0 = performance.now();
    const response = await ask();
    const ms = performance.now() - t0;
    if (!dropped(response) || ms > QUICK_MS) return response;
    onDropped(response.status, ms);
    // eslint-disable-next-line no-restricted-syntax -- plain module, not a component; a single short wait
    await new Promise((go) => setTimeout(go, wait));
  }
  return ask();
}
