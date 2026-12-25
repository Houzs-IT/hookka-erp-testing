// Pure helpers split out of m-finance-lib.ts: that file is shared by the Aging and Receivable screens, so anything added there
// is downloaded with them. These are used by the Finance report screens only.
// ---- freshness: how old are the figures on screen? -----------------------------------------------------------
// (Phase 8, F8-B4/M8.) The report endpoints are serve-stale snapshots: the first open after an idle night can answer
// with yesterday's copy (the body then carries `stale: { builtFrom, sourceMax }`), and the phone paints its saved copy
// before the server answers. The screen says which one it is showing, with the real timestamp: the snapshot's own
// source watermark when the server marked the copy stale, otherwise the moment this phone received the figures.

const MY_TZ = "Asia/Kuala_Lumpur";
const myDay = (ms: number) => new Date(ms).toLocaleDateString("en-CA", { timeZone: MY_TZ });

/** "14:05" for today, "3 Dec, 14:05" for another day (Malaysia time). `iso`/`ms` unreadable -> "". */
export function fmtStamp(when: number | string | null | undefined, nowMs: number): string {
  const ms = typeof when === "number" ? when : when ? new Date(when).getTime() : NaN;
  if (!Number.isFinite(ms)) return "";
  const time = new Date(ms).toLocaleTimeString("en-GB", { timeZone: MY_TZ, hour: "2-digit", minute: "2-digit", hour12: false });
  if (myDay(ms) === myDay(nowMs)) return time;
  const day = new Date(ms).toLocaleDateString("en-GB", { timeZone: MY_TZ, day: "numeric", month: "short" });
  return `${day}, ${time}`;
}

export type Freshness = { kind: "updating" | "stale" | "failed" | "ok"; title: string; text: string };

/** What a finance screen says about its figures. `null` = nothing to say (no figures yet). */
export function freshnessOf(i: {
  hasData: boolean;
  /** When this phone last received the figures (ms), from the saved copy. */
  fetchedAt: number | null;
  /** When the server built them, when it answered from a stored copy. */
  builtAt?: string | null;
  /** The server marked this copy stale: the source watermark it was built from. */
  stale: { builtFrom: string | null } | null;
  /** useCachedJson `updating`: waiting to ask again for the rebuilt copy. */
  updating: boolean;
  /** The last refresh failed while saved figures are on screen. */
  refreshFailed: boolean;
  nowMs: number;
}): Freshness | null {
  if (!i.hasData) return null;
  const saved = fmtStamp(i.builtAt, i.nowMs) || fmtStamp(i.fetchedAt, i.nowMs);
  if (i.updating) return { kind: "updating", title: "Updating…", text: "These are the last saved figures; the new ones are being built and will replace them." };
  if (i.refreshFailed) return { kind: "failed", title: "Couldn't refresh.", text: saved ? `Showing the figures saved at ${saved}.` : "Showing the figures saved on this phone." };
  if (i.stale) {
    const built = fmtStamp(i.stale.builtFrom, i.nowMs);
    return { kind: "stale", title: "These figures may be a little behind.", text: built ? `Built from the books as at ${built}. Reopen this screen in a minute.` : "The server is still rebuilding them. Reopen this screen in a minute." };
  }
  return saved ? { kind: "ok", title: "", text: `Updated ${saved}` } : null;
}
