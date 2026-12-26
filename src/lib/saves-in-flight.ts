// How many saves this tab has sent and not heard back about. Counted at the one entry every request goes
// through (api-client.ts), so that the app never reloads itself while one is on its way.
let sending = 0;

export function saveStarted(): void {
  sending += 1;
}
export function saveEnded(): void {
  sending -= 1;
}
export const savesInFlight = (): number => sending;
