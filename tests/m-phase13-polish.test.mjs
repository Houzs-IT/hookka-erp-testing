// Mobile final polish (P13): touch targets that cannot overlap, the notification entry on every shell surface, and one
// Back rule for Finance. Source pins, like the Phase 12 shell tests: the geometry itself was measured in the browser at
// 360 / 375 / 390 / 430 px and 768 / 1024 px (see the PR).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const M = "src/pages/m/";
const MEET = `${M}screens/comms/meetings/`;

test("P13-5: the tablet header Back is a 44x44 target, glyph and title kept in place", () => {
  const src = read(`${M}components/MobileHeader.tsx`);
  const tablet = src.slice(src.indexOf(": {\n                    // Tablet"));
  assert.match(tablet, /width: 44,\s+height: 44,\s+marginLeft: -10,\s+marginRight: -4,/);
  assert.match(src, /<ChevronLeft size=\{phone \? 20 : 24\} strokeWidth=\{2\} \/>/);
});

test("P13-6: the shared sheet Close is 44x44 and gives its extra size back with negative margins", () => {
  const src = read(`${M}components/Sheet.tsx`);
  assert.match(src, /width: 44,\s+height: 44,\s+margin: "-6px -6px -6px 0",/);
  assert.match(src, /aria-label="Close"/);
});

test("P13-3: the Meetings controls under 44 px get the hit-area class", () => {
  const need = [
    [`${MEET}MeetingsScreen.tsx`, /className="m-hit" aria-label="Close search"/],
    [`${MEET}MeetingEditor.tsx`, /className="m-hit" aria-label="Remove reminder"/],
    [`${MEET}MeetingEditor.tsx`, /className="m-hit" aria-label=\{`Remove \$\{f\.name\}`\}/],
    [`${MEET}MeetingEditor.tsx`, /className="m-hit" aria-label=\{label\} onClick=\{onClick\}/],
    [`${MEET}RoomForm.tsx`, /<button key=\{c\} type="button" className="m-hit" role="radio"/],
    [`${MEET}RoomForm.tsx`, /className="m-hit" aria-label=\{`Less: /],
    [`${MEET}RoomForm.tsx`, /className="m-hit" aria-label=\{`More: /],
    [`${MEET}CalendarPane.tsx`, /className="m-hit" aria-label="Previous month"/],
    [`${MEET}CalendarPane.tsx`, /className="m-hit" aria-label="Next month"/],
    [`${M}screens/comms/comms-kit.tsx`, /className="m-hit" onClick=\{onClose\} aria-label="Close"/],
    [`${M}screens/finance/FinanceTabs.tsx`, /className="m-hit" aria-label=\{dir === "prev"/],
  ];
  for (const [file, re] of need) assert.match(read(file), re, `${file} ${re}`);
});

test("P13-1/2: the half-hour Book-at rows are kept as they are (finer taps would overlap or change the grid)", () => {
  const cal = read(`${MEET}CalendarPane.tsx`);
  assert.match(cal, /const H = 56;/);
  assert.match(cal, /height: H \/ 2, background: "transparent"/);
});

test("P13-9/10: every Finance screen backs out through the shared Back, and the voucher loading shell too", () => {
  const route = read(`${M}screens/finance/FinanceRoute.tsx`);
  assert.match(route, /const back = useBack\(toMenu\);/);
  assert.match(route, /const menuBack = useBack\("\/m\/more"\);/);
  assert.doesNotMatch(route, /onBack=\{\(\) => undefined\}/);
  assert.match(route, /function VoucherLoading\(\{ onBack \}/);
  const tabs = read(`${M}screens/finance/FinanceTabs.tsx`);
  assert.match(tabs, /const back = useBack\("\/m\/finance"\);/);
  assert.match(tabs, /<FinScreen title="Finance Dashboard" onBack=\{back\}>/);
});

test("P13-7: notifications are reachable from the drawer, the tablet rail and the hamburger", () => {
  const drawer = read(`${M}components/NavDrawer.tsx`);
  assert.match(drawer, /function notificationsGroup\(unread: number\): ModuleGroup/);
  assert.match(drawer, /path: "\/m\/updates", label: "Notifications", icon: Bell, badge: unread > 0 \? unreadBadgeText\(unread\) : undefined/);
  assert.match(drawer, /<DrawerModuleList groups=\{\[notificationsGroup\(unread\)\]\} onSelect=\{go\} currentPath=\{`\$\{pathname\}\$\{search\}`\} \/>/);
  const rail = read(`${M}components/LeftRail.tsx`);
  assert.match(rail, /key: NOTIFICATIONS_PATH, label: "Notifications", icon: Bell, path: NOTIFICATIONS_PATH/);
  assert.match(rail, /`\$\{e\.label\}, \$\{badgeText\} unread`/);
  const menu = read(`${M}components/MenuButton.tsx`);
  assert.match(menu, /OWN_COUNT_PATHS = new Set\(\["\/m", "\/m\/", "\/m\/dashboard", "\/m\/updates"\]\)/);
  assert.match(menu, /aria-hidden="true"\s+data-testid="menu-unread-dot"/);
  assert.match(menu, /mode !== "phone" \|\| !drawer\) return null/);
});

test("P13-7: one shared read and one timer, however many surfaces show the count", () => {
  const src = read(`${M}lib/use-unread-count.ts`);
  assert.match(src, /if \(listeners\.size === 1\) stop = start\(\);/);
  assert.match(src, /if \(listeners\.size === 0 && stop\)/);
  assert.match(src, /everyMinute\(BADGE_OFFSET_MS\.notifications, /);
  assert.match(src, /keep the last count/);
  assert.match(src, /subscribeNotifications\(/);
});

test("tablet rail = phone drawer: one module list, same gates, same badges, same order", () => {
  const rail = read(`${M}components/LeftRail.tsx`);
  assert.match(rail, /for \(const g of groups\) \{\s+out\.push\(\{ kind: "section", label: g\.title \}\);/);
  assert.match(rail, /withMenuBadges\(withRoleGates\(visibleModuleGroups\(isNavAllowed\), serverRole\), badges\)/);
  assert.doesNotMatch(rail, /const ENTRIES/, "no second hand-written module list");
  const drawer = read(`${M}components/NavDrawer.tsx`);
  assert.match(drawer, /withMenuBadges\(withRoleGates\(visibleModuleGroups\(isNavAllowed, query\), role\), badges\)/);
});
