// Where a punch was taken, asked of the phone (worker Home).
import type { NoLocationReason } from "../../lib/punch-location";

export type LocationState = "unknown" | "granted" | "denied" | "unavailable";

// PWA permission re-ask suppression. Before ever calling getCurrentPosition
// (which can re-surface the OS prompt and burns a GPS fix), consult the
// Permissions API. When it reports a settled state we use it directly:
//   - 'granted' → "granted" with NO prompt and NO GPS spin-up.
//   - 'denied'  → "denied" with NO prompt (the browser wouldn't ask again anyway).
//   - 'prompt'  → unknown → null, so the caller falls through to the live request.
// Returns null when the API is unsupported (iOS Safari, older browsers) — also
// a fall-through to the live request.
export async function queryLocationPermission(): Promise<LocationState | null> {
  try {
    if (typeof navigator === "undefined" || !navigator.permissions?.query) {
      return null;
    }
    const status = await navigator.permissions.query({
      name: "geolocation" as PermissionName,
    });
    if (status.state === "granted") return "granted";
    if (status.state === "denied") return "denied";
    return null; // 'prompt' — let the caller decide whether to ask.
  } catch {
    return null; // some browsers throw on the geolocation query — fall through.
  }
}

// Punch location (owner 2026-12-27): asked for before every clock in and out,
// with a short wait. A phone that gives none still punches; the server saves it
// without a position, with the reason, and the office sees the mark. Never an
// older fix (maximumAge 0) and never a made-up one.
//
// Permission-aware (BUG-2026-06-27): a phone that says 'denied' is not asked
// again. It is asked on every punch, so a worker who has just allowed it is
// picked up.
const PUNCH_FIX_WAIT_MS = 8000;
// The position timeout does not run while a permission question is on the
// screen; this ends the wait if nobody answers it, or nothing ever does.
const PUNCH_ANSWER_WAIT_MS = 20_000;

type PunchPlace = { lat: number; lng: number } | { noLocation: NoLocationReason };

export async function getPunchLocation(): Promise<PunchPlace> {
  if (typeof navigator === "undefined" || !navigator.geolocation) {
    return { noLocation: "unavailable" };
  }
  if ((await queryLocationPermission()) === "denied") return { noLocation: "denied" };
  return new Promise((resolve) => {
    // eslint-disable-next-line no-restricted-syntax -- not a component: this guard ends with the request it guards
    const guard = setTimeout(() => resolve({ noLocation: "timeout" }), PUNCH_ANSWER_WAIT_MS);
    const done = (place: PunchPlace) => {
      clearTimeout(guard);
      resolve(place);
    };
    // enableHighAccuracy:false → uses wifi/cell, not just GPS satellites, so a
    // fix arrives INDOORS. ±50-100m is usually enough for the 150 m fence.
    navigator.geolocation.getCurrentPosition(
      (pos) => done({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      // 1 = PERMISSION_DENIED, 3 = TIMEOUT, 2 = no position.
      (err) => done({ noLocation: err?.code === 1 ? "denied" : err?.code === 3 ? "timeout" : "unavailable" }),
      { enableHighAccuracy: false, timeout: PUNCH_FIX_WAIT_MS, maximumAge: 0 },
    );
  });
}
