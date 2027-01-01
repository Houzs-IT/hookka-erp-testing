// System Health moved to IT Support. What people still read here, who changed what and who signed in, has its own
// page for Super Admin, and the old address says where the rest went.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { SYSTEM_HEALTH_URL } from "../src/lib/it-support-link.ts";
import { inWords } from "../src/lib/change-words.ts";

const read = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const page = read("pages/admin/change-history.tsx");
const routes = read("dashboard-routes.tsx");

test("both addresses are behind the Super Admin check", () => {
  for (const [path, name] of [["/admin/change-history", "ChangeHistory"], ["/admin/health", "AdminHealth"]]) {
    const at = routes.slice(routes.indexOf(`path: '${path}'`));
    assert.match(at.slice(0, 200), new RegExp(`<RequireRole role="SUPER_ADMIN">\\s*<S><${name} /></S>`));
  }
});

test("the menus show Change History and no System Health", () => {
  for (const f of ["components/layout/sidebar.tsx", "pages/m/nav.ts"]) {
    assert.match(read(f), /"\/admin\/change-history"/);
    assert.doesNotMatch(read(f), /\/admin\/health|System Health/);
  }
});

test("the old address links to IT Support and to the history, and reads nothing", () => {
  const moved = read("pages/admin/health.tsx");
  assert.equal(SYSTEM_HEALTH_URL, "https://support.houzscentury.com/health");
  assert.match(moved, /href=\{SYSTEM_HEALTH_URL\}/);
  assert.match(moved, /to="\/admin\/change-history"/);
  assert.doesNotMatch(moved, /useCachedJson|fetch\(/);
  for (const gone of ["slow-times", "scan-times", "freeze-causes"]) assert.ok(!existsSync(new URL(`../src/pages/admin/${gone}.tsx`, import.meta.url)));
});

test("a history that could not be read is never shown as an empty one", () => {
  assert.equal([...page.matchAll(/if \(error \|\| data\?\.unavailable\) return <NotRead onRetry=\{refresh\} \/>;/g)].length, 2);
  const route = read("api/routes/admin-health.ts");
  for (const name of ["audit-feed", "security-events"]) {
    const at = route.indexOf(`[admin-health] ${name} query failed`);
    assert.ok(at > 0);
    assert.match(route.slice(at, at + 300), /unavailable: true/);
  }
});

test("a stored code reads as words", () => {
  assert.equal(inWords("purchase-orders"), "Purchase orders");
  assert.equal(inWords("SUPER_ADMIN"), "Super admin");
  assert.equal(inWords("session.open"), "Session open");
});
