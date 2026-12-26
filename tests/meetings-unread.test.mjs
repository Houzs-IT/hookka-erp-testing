// meetings-unread.test.mjs — the Meetings count on the menus (src/lib/meetings-unread.ts, src/pages/m/nav.ts).
//   1. The count is read from the shared badge reply and is never negative or garbage.
//   2. The phone menus put it on the Meetings row only, capped at "99+", and show nothing at 0.
import test from "node:test";
import assert from "node:assert/strict";

const { mergeBadges } = await import("../src/lib/shell-badges.ts");
const { withMeetingsBadge } = await import("../src/pages/m/nav.ts");

test("the count comes from the badge reply, never negative or garbage; no answer keeps it", () => {
  const prev = { meetings: 7 };
  assert.equal(mergeBadges(prev, { meetings: 3 }).meetings, 3);
  assert.equal(mergeBadges(prev, { meetings: 0 }).meetings, 0);
  assert.equal(mergeBadges(prev, { meetings: -1 }).meetings, 0);
  assert.equal(mergeBadges(prev, { meetings: "x" }).meetings, 0);
  assert.equal(mergeBadges(prev, { meetings: null }).meetings, 7);
  assert.equal(mergeBadges(prev, null).meetings, 7);
});

test("the phone menus badge only the Meetings row", () => {
  const groups = [{ title: "System", items: [{ label: "Meetings", path: "/m/meetings" }, { label: "IT Support", path: "/m/it-support" }] }];
  const out = withMeetingsBadge(groups, 5);
  assert.equal(out[0].items[0].badge, 5);
  assert.equal(out[0].items[1].badge, undefined);
  assert.equal(withMeetingsBadge(groups, 120)[0].items[0].badge, "99+");
  assert.equal(withMeetingsBadge(groups, 0), groups);
});
