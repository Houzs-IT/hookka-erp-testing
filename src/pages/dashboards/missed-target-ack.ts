// Per-tab memory of which daily-target alerts were already acknowledged (Phase 12 D12-1).
//
// The server stays the source of truth: "Got it" still POSTs `…/missed-target/seen`, and a fresh page load asks the
// server again. This only covers the gap on the phone, where the alert is mounted on Home and Home mounts again on
// every return to it: the alert endpoint is cached for 300 s server-side (S-12-7), so without this a user who tapped
// "Got it" would see the same dialog again on the next visit to Home within five minutes.
//
// Scoped to the signed-in user AND the alert day, so another user on the same tab, or tomorrow's alert, is never hidden.
const acked = new Set<string>();

export function ackKey(userId: string | null | undefined, day: string): string {
  return `${userId || "anonymous"}|${day}`;
}

export function isAcked(userId: string | null | undefined, day: string): boolean {
  return acked.has(ackKey(userId, day));
}

export function markAcked(userId: string | null | undefined, day: string): void {
  acked.add(ackKey(userId, day));
}

/** Test seam. */
export function resetAcked(): void {
  acked.clear();
}
