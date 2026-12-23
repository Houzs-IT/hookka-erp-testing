// AI Connector approval delegation (PR C): small pure helpers shared by the
// Approvals tab (AiDelegationPanel / AiConnectorApprovals) and the phone screen.
// Kept out of the component files for fast refresh.

const DAY = 86_400_000;
const myDay = (t: number): string => new Date(t + 8 * 3600_000).toISOString().slice(0, 10);

/** Today + n days in Malaysia time, YYYY-MM-DD (the date picker's min / max). */
export function delegationMaxDay(n: number, now = Date.now()): string {
  return new Date(Date.parse(`${myDay(now)}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
}

/** "until 24 Dec" — the last day of a delegation that ends at the end of that day (Malaysia time). */
export function delegationUntilLabel(endsAt: string): string {
  const t = Date.parse(endsAt);
  if (Number.isNaN(t)) return "";
  const last = new Date(`${myDay(t - 1)}T00:00:00Z`);
  return `until ${last.getUTCDate()} ${last.toLocaleString("en-GB", { month: "short", timeZone: "UTC" })}`;
}

/** "for Ali" — the tag on a colleague's change this person approves for. */
export function forOwnerTag(name: string): string {
  return `for ${name}`;
}
