// The GET /api/dashboard/prototype feed's version and 60s KV key, here so a
// writer (the DO update, HK-0212) can drop the copy without importing the route.
// Bump the version when the payload shape changes; the history is in
// src/api/routes/dashboard-prototype.ts above `kvKey`.
export const PROTOTYPE_FEED_V = "v17";

export function dashboardPrototypeKvKey(orgId: string): string {
  return `dashboard:prototype:${orgId}:${PROTOTYPE_FEED_V}`;
}
