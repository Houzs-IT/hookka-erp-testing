// ---------------------------------------------------------------------------
// ai-connector-ui.test.mjs — Settings › AI Connector switch layout (owner
// 2026-12-16, "the switches are confusing"): approvals on top for everyone,
// the main switch named as the main switch, module switches right under it,
// the named actions as "Built-in actions", and a top-bar badge linking to the
// approvals. UI and text only: the API calls behind each switch are unchanged.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p) => readFileSync(resolve(process.cwd(), p), "utf8").replace(/\r\n/g, "\n");
const page = read("src/pages/settings/AiConnector.tsx");
const modules = read("src/pages/settings/AiConnectorModules.tsx");
const approvals = read("src/pages/settings/AiConnectorApprovals.tsx");
const badge = read("src/components/layout/ai-approvals-badge.tsx");
const topbar = read("src/components/layout/topbar.tsx");
const sidebar = read("src/components/layout/sidebar.tsx");
const admin = read("src/api/routes/mcp-admin.ts");
const lib = await import("../src/lib/ai-approvals.ts");

const at = (s, needle) => {
  const i = s.indexOf(needle);
  assert.ok(i >= 0, `missing: ${needle}`);
  return i;
};

test("approvals: rendered for every signed-in person, first thing under the page header", () => {
  assert.match(page, /\n {6}<AiConnectorApprovals \/>\n/, "not behind any condition");
  assert.ok(!/actionsEnabled && <AiConnectorApprovals/.test(page), "no longer hidden when the main switch is off");
  assert.ok(at(page, "<PageHeader") < at(page, "<AiConnectorApprovals />"));
  assert.ok(at(page, "<AiConnectorApprovals />") < at(page, "Connector URL — paste"), "above everything else");
});

test("approvals: anchor #ai-approvals, empty state that explains it, scrolls into view from the link", () => {
  assert.match(approvals, /id="ai-approvals"/);
  assert.ok(!/if \(!rows\) return null;/.test(approvals), "the section is always there, even while loading");
  assert.match(approvals, /AI changes waiting for your approval/);
  assert.match(approvals, /Nothing waiting for you\./);
  assert.match(approvals, /only your own Approve on this page makes the change/);
  assert.match(approvals, /window\.location\.hash === "#ai-approvals"/);
  assert.match(approvals, /window\.dispatchEvent\(new Event\(AI_APPROVALS_CHANGED\)\)/, "badge refreshes after a decision");
});

test("main switch: named as the main switch; help says off = nothing below, on = each module still needs its own", () => {
  assert.match(page, /Allow AI to make changes \(main switch\)/);
  assert.ok(!/Allow AI actions \(meetings, email\)/.test(page), "old title gone");
  assert.match(page, /When this is off, nothing below works/);
  assert.match(page, /When it is on, each module \(and each built-in action\) below still needs its own switch/);
  // same API call as before
  assert.match(page, /api\("\/api\/mcp-admin\/admin\/actions", \{ method: "POST", body: JSON\.stringify\(\{ enabled: !ov\.actionsEnabled \}\) \}\)/);
});

test("order: main switch → AI changes by module → Built-in actions, before the rest of the admin page", () => {
  const main = at(page, "Allow AI to make changes (main switch)</h2>");
  const mods = at(page, "<AiConnectorModules");
  const built = at(page, "<AiConnectorBuiltIn");
  assert.ok(main < mods && mods < built, "main → modules → built-in");
  assert.ok(built < at(page, '"Allowed to connect"'), "switches come before the stats and people");
  assert.ok(!/AI write actions/.test(page), "the old separate card is folded into Built-in actions");
});

test("module rows: name, N normal · M high-risk changes, Normal switch, High-risk disabled until Normal is on", () => {
  assert.match(modules, /AI changes by module/);
  assert.match(modules, /moduleCounts\(m\)/);
  assert.match(modules, /<SwitchCell title="Normal"/);
  assert.match(modules, /<SwitchCell title="High-risk"/);
  assert.match(modules, /disabled=\{busy \|\| !s\.on\}/, "High-risk waits for Normal");
  assert.match(modules, /onSet\(m\.module, false, !s\.on\)/);
  assert.match(modules, /onSet\(m\.module, true, !s\.high\)/);
  assert.match(modules, /placeholder="Find a module"/, "search kept");
  assert.match(modules, /Only modules that are on/, "filter kept");
  assert.match(modules, /High-risk = cancel, void, money, salary, users and access, and mass changes\. Each one also needs the person's own Approve/);
  assert.equal(lib.moduleCounts({ normal: 3, high: 1 }), "3 normal · 1 high-risk changes");
  assert.equal(lib.niceModule("sales-orders"), "Sales orders");
});

test("built-in actions: meetings, email, Mail Center replies, notes, PO approve — same switch API", () => {
  for (const l of ["Book meetings", "Send emails", "Reply to Mail Center threads", "Add notes to purchase orders and service cases", "Approve purchase orders"]) {
    assert.ok(page.includes(l), l);
  }
  assert.match(modules, /Built-in actions/);
  assert.match(page, /on: null/, "meetings and email follow the main switch (no switch of their own, as before)");
  assert.match(page, /api\("\/api\/mcp-admin\/admin\/write-actions", \{ method: "POST", body: JSON\.stringify\(\{ action: key, enabled \}\) \}\)/);
});

test("top bar: badge links to the approvals, only the count is polled, hidden at 0", () => {
  assert.match(topbar, /<AiApprovalsBadge \/>/);
  assert.match(badge, /to=\{AI_APPROVALS_HREF\}/);
  assert.equal(lib.AI_APPROVALS_HREF, "/settings/ai-connector#ai-approvals");
  assert.match(badge, /\/api\/mcp-admin\/me\/approvals\/count/);
  assert.match(badge, /useInterval\(.*, 60_000, /);
  assert.match(badge, /if \(waiting <= 0\) return null;/);
  assert.equal(lib.aiApprovalsLabel(1), "1 AI change waiting for your approval");
  assert.equal(lib.aiApprovalsLabel(3), "3 AI changes waiting for your approval");
  // the count endpoint: the person's own session only, never an AI token
  const route = admin.slice(at(admin, 'app.get("/me/approvals/count"'), at(admin, 'app.get("/me/approvals", '));
  assert.match(route, /viaAiToken\(c\)/);
  assert.match(route, /waitingApprovalCount\(c\.var\.DB, uid\(c\)\)/);
});

test("every login reaches the page: no role guard on the route, menu link always shown", () => {
  const routes = read("src/dashboard-routes.tsx");
  assert.match(routes, /\{ path: '\/settings\/ai-connector', element: <S><SettingsAiConnector \/><\/S> \}/);
  assert.match(sidebar, /href === "\/settings\/ai-connector" \|\| isNavAllowed\(href\)/);
});
