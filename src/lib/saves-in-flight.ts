// How many saves this tab has sent and not heard back about. Counted at the one entry every request goes
// through (api-client.ts), so that the app never reloads itself while one is on its way.
let sending = 0;
let endedAt = 0;

export function saveStarted(): void {
  sending += 1;
}
/** `background` = a signal the app sends on its own, which is nobody's work. */
export function saveEnded(background = false): void {
  sending -= 1;
  if (!background) endedAt = Date.now();
}
export const lastSaveEndedAt = (): number => endedAt;
export const savesInFlight = (): number => sending;
