// The 390px phone Sales Order screens must not change by accident. (Re-captured 2026-11-04: Mr Lim
// required the desktop status actions on the phone, so the detail now carries the action bar / permission
// note; the nine detail fingerprints that include it were regenerated on purpose. The list fingerprints
// and the two detail cases with no action — READY_TO_SHIP and DELIVERED without permissions — are untouched.)
// (Re-captured 2026-12-01, BUG-2026-12-01-640: M_MAX_WIDTH 414 → 600 changes the phone header's inline
// maxWidth only. Proven by re-running with 414: all 15 pass. A 390px screen looks the same under either cap.)
// (Re-captured 2026-12-01, BUG-2026-12-01-646: list-390 / list-600 only. The "All" revenue no longer counts
// the fixture's Draft order: RM 27,100.00 → 25,900.00. Proven by putting the old figure back: both hashes match.)
// (Re-captured 2026-12-01, BUG-2026-12-01-650: the three list cases. The list now opens on a new "Open" chip
// (owner's choice). Proven: rendered on "All" via ?v= with the Open chip removed, all three match the old hashes.)
// (Re-captured 2026-12-01, BUG-2026-12-01-657: detail-390-IN_PRODUCTION only. Its stage line read "Done: Draft"
// for an order whose history never shows DRAFT; it now reads "Done: Order created". Proven: with the label
// forced back to "Draft", all 15 cases match the old hashes.)
// (Re-captured 2026-12-01, owner: "anything floating in the detail, put in the option". The status action
// bar and its note left the page for the header's ⋯ "More actions" sheet, so every detail case that showed
// the bar changed (all but READY_TO_SHIP / DELIVERED). Proven: with HEAD's SalesOrderActionBar rendered back
// in, all 15 cases match the previous hashes.)
// (Re-captured 2026-12-28: all 15. The header's status-bar padding now also adds var(--review-strip, 0px), room
// for the store-review strip; it is 0 elsewhere. Proven: with that text put back to the old
// env(safe-area-inset-top), all 15 match the previous hashes.)
// (Re-captured 2026-12-30, BUG-2026-12-30-132356: DRAFT, IN_PRODUCTION, READY_TO_SHIP, DELIVERED. The stage line
// uses the words of the computer, "Pending Delivery" and "Dispatched". Proven: with the old words put back, all match.)
// The approved layout must not change while the tablet layouts are migrated. This server-renders the ENTRY screens in phone mode with
// fixture data and compares the markup fingerprint with the one captured from
// upstream/staging before the migration (tests/fixtures/m-sales-phone-golden.json).
// Fixture data only: it proves the phone DOM + inline styles are byte-identical for
// these order shapes, not that real orders render well, and not how it looks on a device.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { renderScreen, soFixture, withFrozenClock, GOLDEN_NOW } from "./_ssr-sales.mjs";

const golden = JSON.parse(readFileSync(new URL("./fixtures/m-sales-phone-golden.json", import.meta.url), "utf8"));
const fp = (html) => createHash("sha256").update(html).digest("hex").slice(0, 16);

const DETAIL = ["src/pages/m/screens/SalesDetailScreen.tsx", "SalesDetailScreen"];
const LIST = ["src/pages/m/screens/SalesScreen.tsx", "SalesScreen"];

const detailCases = {
  "detail-390-DRAFT": { width: 390, fixture: soFixture({ status: "DRAFT" }) },
  "detail-390-CONFIRMED": { width: 390, fixture: soFixture({ status: "CONFIRMED" }) },
  "detail-390-IN_PRODUCTION": { width: 390, fixture: soFixture({ status: "IN_PRODUCTION" }) },
  "detail-390-READY_TO_SHIP": { width: 390, fixture: soFixture({ status: "READY_TO_SHIP" }) },
  "detail-390-DELIVERED": { width: 390, fixture: soFixture({ status: "DELIVERED" }) },
  "detail-390-CANCELLED": { width: 390, fixture: soFixture({ status: "CANCELLED" }) },
  "detail-390-ON_HOLD": { width: 390, fixture: soFixture({ status: "ON_HOLD" }) },
  "detail-390-nonotes": { width: 390, fixture: soFixture({ notes: "" }) },
  "detail-390-longnotes": {
    width: 390,
    fixture: soFixture({ notes: "Line one.\nLine two with more text that goes on and on to exceed the clamp threshold for sure. ".repeat(3) }),
  },
  "detail-390-noitems": { width: 390, fixture: soFixture({ items: [] }) },
  "detail-600-CONFIRMED": { width: 600, fixture: soFixture({ status: "CONFIRMED" }) },
};

for (const [name, opts] of Object.entries(detailCases)) {
  test(`phone Sales Order detail is unchanged: ${name}`, async () => {
    const html = await withFrozenClock(GOLDEN_NOW, () => renderScreen(...DETAIL, opts));
    assert.equal(fp(html), golden.detail[name]);
  });
}

const listCases = {
  "list-390": { width: 390 },
  "list-390-empty": { width: 390, list: { success: true, data: [] } },
  "list-600": { width: 600 },
};

for (const [name, opts] of Object.entries(listCases)) {
  test(`phone Sales Orders list is unchanged: ${name}`, async () => {
    // Frozen clock: these screens show countdowns to Expected DD, which depend on today.
    const html = await withFrozenClock(GOLDEN_NOW, () => renderScreen(...LIST, { route: "/m/sales", routePath: "/m/sales", ...opts }));
    assert.equal(fp(html), golden.list[name]);
  });
}

test("the golden set covers every order status chip the list offers", () => {
  for (const st of ["DRAFT", "CONFIRMED", "IN_PRODUCTION", "READY_TO_SHIP", "DELIVERED", "CANCELLED"]) {
    assert.ok(golden.detail[`detail-390-${st}`], st);
  }
});
