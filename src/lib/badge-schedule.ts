// The unread-count badges each ask once a minute. Their own offsets keep them
// from all reaching the server in the same instant.
export const BADGE_OFFSET_MS = {
  mail: 0,
  meetings: 12_000,
  itSupport: 24_000,
  aiApprovals: 36_000,
  notifications: 48_000,
} as const;

/** `fn` every minute, the first time at 60 s + `offsetMs`. Returns the stop. */
export function everyMinute(offsetMs: number, fn: () => void): () => void {
  let timer: number | undefined;
  // eslint-disable-next-line no-restricted-syntax -- plain helper, not a component; the caller owns the stop
  const wait = window.setTimeout(() => {
    // eslint-disable-next-line no-restricted-syntax -- same
    timer = window.setInterval(fn, 60_000);
  }, offsetMs);
  return () => {
    window.clearTimeout(wait);
    window.clearInterval(timer);
  };
}
