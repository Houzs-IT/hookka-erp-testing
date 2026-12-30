// What each dashboard tab asks GET /api/dashboard/prototype for. The whole feed
// is 6.6 MB, so nobody asks for all of it (src/api/lib/dashboard-feed-sections.ts
// cuts it). The fetch cache is keyed by URL: a tab and every card in it, on the
// desktop and on the phone, use the SAME string from here, so a tab is one
// download. tests/dashboard-feed-sections.test.mjs fails when a reader uses a
// section its URL does not ask for.
export const DASHBOARD_FEED_URL = "/api/dashboard/prototype";

/** The period picker and "Today's problems": a few numbers, worked out on the server. */
export const SUMMARY_FEED_URL = `${DASHBOARD_FEED_URL}?sections=summary`;
export const SALES_FEED_URL = `${DASHBOARD_FEED_URL}?sections=sales`;
export const OPERATIONS_FEED_URL = `${DASHBOARD_FEED_URL}?sections=production,lim,inventory`;
export const PEOPLE_FEED_URL = `${DASHBOARD_FEED_URL}?sections=employee`;
export const SERVICE_FEED_URL = `${DASHBOARD_FEED_URL}?sections=service`;
export const OVERVIEW_FEED_URL = `${DASHBOARD_FEED_URL}?sections=sales,production,delivery,inventory,purchase,service,employee`;
