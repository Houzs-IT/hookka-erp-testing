// Hookka's own sign-in page asks for the code since this day. A two-step setup
// finished earlier was never asked for here, so the phone behind it may be gone:
// it is offered as "set up again" instead of closing the door on the person.
export const CODE_ASKED_SINCE = "2026-12-26T04:30:00.000Z";

export function signInAsksForCode(enrolledAt: string | null | undefined): boolean {
  const at = Date.parse(String(enrolledAt ?? ""));
  return Number.isFinite(at) && at >= Date.parse(CODE_ASKED_SINCE);
}
