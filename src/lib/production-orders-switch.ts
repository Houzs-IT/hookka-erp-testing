// The Production Orders screens and MRP "WIP by department" are live for the
// owner's test on staging only. He approved the rest of the stock work for the
// live system on 2026-12-24 and not yet these two. To open them everywhere:
// delete this file and its uses, and "On the test site only for now." in
// src/api/lib/howto/screens-production.ts.
//
// The code underneath ships with the rest: stock in, Swap and Damaged use it.
export const productionOrdersOn = (host: string): boolean => /^(staging\.|localhost$|127\.0\.0\.1$)/.test(host);

/** The same for a screen. Off when there is no browser window (tests). */
export const PRODUCTION_ORDERS_ON = typeof location !== "undefined" && productionOrdersOn(location.hostname);
