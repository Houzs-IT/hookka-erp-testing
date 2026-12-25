// m-phase12-shell.test.mjs — Phase 12 "Remaining modules and mobile shell" rules.
//
//   B12-10  Back: history only when the previous entry is a known /m page; else go UP the route tree
//   B12-2/11 Not Found instead of Home / ComingSoon          B12-4  R&D zero budget
//   B12-6   user-card text                                    B12-7  sign-out failure handling
//   B12-8   login redirect validation (+ desktop login regression)
//   D12-1   daily-target dialog on phone Home only, ack scoped to user + day
//   B12-12  /finance notification link                        B12-13 touch targets
// Run: node --import tsx/esm --test tests/m-phase12-shell.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isMobilePath, mobileParent, resolveBack } from "../src/pages/m/lib/back-target.ts";
import { historyIdx, previousEntry, recordEntry } from "../src/lib/nav-trail.ts";
import { safeNextPath, needsFullLoad, explicitLoginTarget } from "../src/lib/safe-next.ts";
import { toMobilePath, phoneTargetForDesktopPath } from "../src/pages/m/lib/notification-links.ts";
import { ackKey, isAcked, markAcked, resetAcked } from "../src/pages/dashboards/missed-target-ack.ts";
import { memberMeta, roleChip } from "../src/pages/m/lib/usermgmt-lib.ts";
import { costBreakdown, summary } from "../src/pages/m/screens/rd/rd-lib.ts";
import { requestServerSignOut } from "../src/pages/m/lib/sign-out.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
// modules.ts pulls in the API alias, which node cannot resolve: read the registered slugs from the source instead.
const MODULES_SRC = read("src/pages/m/config/modules.ts");
const SLUGS = [...MODULES_SRC.matchAll(/^\s*slug: "([a-z-]+)"/gm)].map((m) => m[1]);
const fakeStore = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, String(v)) }; };

// ---- B12-10 Back --------------------------------------------------------------------------------------------------
test("mobileParent walks up the route tree", () => {
  assert.equal(mobileParent("/m/sales/so-1"), "/m/sales");
  assert.equal(mobileParent("/m/sales/so-1/item/3"), "/m/sales/so-1", "a line item returns to its document");
  assert.equal(mobileParent("/m/sales"), "/m");
  assert.equal(mobileParent("/m/updates"), "/m");
  assert.equal(mobileParent("/m"), "/m");
  assert.equal(mobileParent("/m/serviceorders/sv/9"), "/m/serviceorders");
  assert.equal(mobileParent("/m/serviceorders/sv/9/edit"), "/m/serviceorders/sv/9");
  assert.equal(mobileParent("/m/serviceorders/sv/new"), "/m/serviceorders");
  assert.equal(mobileParent("/m/finance/invoices/5"), "/m/finance/invoices");
  assert.equal(mobileParent("/m/finance/invoices"), "/m/finance");
  assert.equal(mobileParent("/m/finance"), "/m");
  assert.equal(mobileParent("/m/receivables/aging/c1"), "/m/receivables/aging");
  assert.equal(mobileParent("/m/production/po-1?x=1"), "/m/production", "query is ignored");
  assert.equal(mobileParent("/somewhere"), "/m/more", "a full computer page goes back to the menu");
});

test("isMobilePath accepts only the phone shell", () => {
  for (const p of ["/m", "/m/", "/m/sales", "/m/sales/1"]) assert.equal(isMobilePath(p), true, p);
  for (const p of ["/mail", "/sales/1", "/login", "/dashboard", "", null, undefined, "/mx"]) assert.equal(isMobilePath(p), false, String(p));
});

test("Back: valid in-app history is preserved, everything else falls back to the module list", () => {
  const at = "/m/sales/so-1";
  // cold start / shared link / notification / bookmark / PWA launch: idx 0
  assert.deepEqual(resolveBack({ idx: 0, previousPath: null, pathname: at }), { kind: "replace", to: "/m/sales" });
  // idx 0 even when an earlier path is known (stale trail from another document)
  assert.deepEqual(resolveBack({ idx: 0, previousPath: "/m/sales", pathname: at }), { kind: "replace", to: "/m/sales" });
  // in-app: previous is a phone page
  assert.deepEqual(resolveBack({ idx: 2, previousPath: "/m/sales", pathname: at }), { kind: "history" });
  assert.deepEqual(resolveBack({ idx: 1, previousPath: "/m/inventory/wip-1", pathname: "/m/production/po-1" }), { kind: "history" }, "WIP → Production Order → Back returns to the WIP");
  // idx > 0 but the previous entry is NOT a phone page: desktop path that redirects forward, login, external app page
  for (const prev of ["/sales/so-1", "/dashboard", "/login", "/mail", null]) {
    assert.deepEqual(resolveBack({ idx: 3, previousPath: prev, pathname: at }), { kind: "replace", to: "/m/sales" }, String(prev));
  }
  // a screen's own fallback wins
  assert.deepEqual(resolveBack({ idx: 0, previousPath: null, pathname: "/m/usermgmt/u1", fallback: "/m/usermgmt" }), { kind: "replace", to: "/m/usermgmt" });
  assert.deepEqual(resolveBack({ idx: 0, previousPath: null, pathname: "/m/production/po-1" }), { kind: "replace", to: "/m/production" });
});

test("nav trail: records by idx, drops stale forward entries, survives only what this tab rendered", () => {
  const s = fakeStore();
  recordEntry(0, "/m/sales", s);
  recordEntry(1, "/m/sales/so-1", s);
  recordEntry(2, "/m/production/po-1", s);
  assert.equal(previousEntry(2, s), "/m/sales/so-1");
  assert.equal(previousEntry(1, s), "/m/sales");
  assert.equal(previousEntry(0, s), null, "idx 0 has no previous entry");
  // Back to idx 1, then a push replaces the old idx 2
  recordEntry(1, "/m/sales/so-1", s);
  recordEntry(2, "/m/inventory", s);
  assert.equal(previousEntry(2, s), "/m/sales/so-1");
  assert.equal(previousEntry(3, s), "/m/inventory");
  recordEntry(1, "/m/sales/so-1", s); // POP back again drops idx 2+
  assert.equal(previousEntry(3, s), null);
  // unknown / blocked storage never throws and never invents a path
  assert.equal(previousEntry(5, null), null);
  assert.doesNotThrow(() => recordEntry(1, "/m", null));
  assert.equal(previousEntry(2, { getItem: () => "{not json", setItem() {} }), null);
  assert.equal(historyIdx(null), 0);
  assert.equal(historyIdx({ idx: 4 }), 4);
  assert.equal(historyIdx({ idx: -1 }), 0);
  assert.equal(historyIdx({ idx: "x" }), 0);
});

test("a phone sent from a desktop path: the redirect replaces, and a pushed desktop page is never gone back to", () => {
  // DashboardLayout redirects with <Navigate replace>: the desktop entry is gone, idx stays 0
  const layout = read("src/layouts/DashboardLayout.tsx");
  assert.match(layout, /const to = asked \|\| fullAt === pathname \? null : phoneTargetForDesktopPath\(pathname, search\);\s*return to \? <Navigate to=\{to\} replace \/>/);
  assert.equal(phoneTargetForDesktopPath("/sales/so-1", ""), "/m/sales/so-1");
  assert.deepEqual(resolveBack({ idx: 0, previousPath: null, pathname: "/m/sales/so-1" }), { kind: "replace", to: "/m/sales" });
  // the router records every location, including desktop ones, so the previous desktop entry is known and refused
  const router = read("src/router.tsx");
  assert.match(router, /recordEntry\(historyIdx\(window\.history\.state\), router\.state\.location\.pathname\)/);
  assert.match(router, /router\.subscribe\(\(state\) => \{\s*recordEntry\(historyIdx\(window\.history\.state\), state\.location\.pathname\)/);
});

// PayrollSection closes a payslip OVERLAY that was opened by pushing ?pay= on the same page; its idx check decides between
// "pop that entry" and "delete the param", never between pages, so it is not a Back button and stays as is.
const PAYROLL_OVERLAY = "src/pages/m/screens/employees/PayrollSection.tsx";
test("no phone screen calls navigate(-1) directly any more", () => {
  const offenders = [];
  const walk = (dir) => {
    for (const f of readdirSync(new URL(`../${dir}`, import.meta.url))) {
      const rel = `${dir}/${f}`;
      if (statSync(new URL(`../${rel}`, import.meta.url)).isDirectory()) walk(rel);
      else if (/\.tsx?$/.test(f) && rel !== "src/pages/m/lib/use-back.ts" && rel !== PAYROLL_OVERLAY && /navigate\(-1\)/.test(read(rel))) offenders.push(rel);
    }
  };
  walk("src/pages/m");
  assert.deepEqual(offenders, []);
  const hook = read("src/pages/m/lib/use-back.ts");
  assert.match(hook, /resolveBack/);
  assert.match(hook, /navigate\(d\.to, \{ replace: true \}\)/);
  // the six private idx-only copies and inventory's are gone: nothing reads history.state.idx outside the helper
  for (const f of ["orders/LegacyOrderDetail", "orders/SvOrderDetail", "rd/RdDetailScreen", "threepl/ProviderDetailScreen", "usermgmt/AccountDetailScreen", "usermgmt/UserMgmtScreen", "inventory/inv-data"]) {
    assert.doesNotMatch(read(`src/pages/m/screens/${f}.${f.endsWith("inv-data") ? "ts" : "tsx"}`), /history\.state/, f);
  }
});

// ---- B12-2 / B12-11 Not Found -------------------------------------------------------------------------------------
test("unknown /m routes and detail-less modules show Not Found, not Home or a placeholder", () => {
  const layout = read("src/pages/m/MobileLayout.tsx");
  assert.match(layout, /<Route path="\*" element=\{<NotFoundScreen \/>\} \/>/);
  assert.doesNotMatch(layout, /<ComingSoon/);
  assert.match(layout, /<NotFoundScreen returnTo=\{`\/m\/\$\{cfg\.slug\}`\} returnLabel=\{`Back to \$\{cfg\.title\}`\} \/>/, "Planning detail returns to Planning");
  const nf = read("src/pages/m/screens/NotFoundScreen.tsx");
  assert.match(nf, /Screen not found/);
  assert.match(nf, /replace: true/);
  assert.throws(() => read("src/pages/m/screens/ComingSoon.tsx"), "the placeholder is gone");
  // planning is the one module with neither a detail config nor a custom detail
  assert.ok(SLUGS.includes("planning"));
  const at = MODULES_SRC.indexOf('slug: "planning"');
  const block = MODULES_SRC.slice(at, MODULES_SRC.indexOf("};", at));
  assert.doesNotMatch(block, /detail:/);
});

test("every /m path written in the app resolves to a real route (nothing relied on the old Home catch-all)", () => {
  const layout = read("src/pages/m/MobileLayout.tsx");
  const known = new Set(["more", "dashboard", "meetings", "it-support", "updates", "outsource-issue", "finance", "receivables", "serviceorders", "ai-approvals", ...SLUGS]);
  for (const seg of ["more", "dashboard", "meetings", "it-support", "updates", "outsource-issue", "finance", "ai-approvals"]) {
    assert.match(layout, new RegExp(`path="/?${seg}(/|")`), seg);
  }
  const bad = new Set();
  const walk = (dir) => {
    for (const f of readdirSync(new URL(`../${dir}`, import.meta.url))) {
      const rel = `${dir}/${f}`;
      if (statSync(new URL(`../${rel}`, import.meta.url)).isDirectory()) walk(rel);
      else if (/\.tsx?$/.test(f)) for (const m of read(rel).matchAll(/["'`]\/m\/([a-z0-9-]+)/g)) if (!known.has(m[1])) bad.add(`${rel}: /m/${m[1]}`);
    }
  };
  walk("src");
  assert.deepEqual([...bad], []);
});

// ---- B12-4 R&D zero budget ----------------------------------------------------------------------------------------
test("R&D: a zero budget is 'not set', not 0.0% of RM 0.00", () => {
  const p = (budget, actual) => ({ totalBudget: budget, actualCost: actual, labourCost: { effectiveLabourCostSen: 0, partTimeFixedCostSen: 0, isManualLabourCost: false } });
  assert.equal(costBreakdown(p(0, 0), null).hasBudget, false);
  assert.equal(costBreakdown(p(0, 500), null).hasBudget, false);
  assert.equal(costBreakdown(p(10000, 2500), null).hasBudget, true);
  assert.equal(costBreakdown(p(10000, 2500), null).pct, 25, "budgeted projects are unchanged");
  assert.equal(summary([], "2026-12-08").hasBudget, false);
  const screen = read("src/pages/m/screens/rd/RdScreen.tsx");
  assert.match(screen, /No budget set/);
  assert.match(screen, /s\.hasBudget \? pct1\(s\.utilization\) : "—"/);
  assert.match(read("src/pages/m/screens/rd/RdDetailScreen.tsx"), /cost\.hasBudget \?/);
});

// ---- B12-6 user card ----------------------------------------------------------------------------------------------
test("user card: repeated text is shown once, the role chip stays", () => {
  const a = (o) => ({ department: "", position: "", role: "STAFF", ...o });
  assert.equal(memberMeta(a({ department: "R&D", position: "R&D", role: "R_AND_D" })), "", "department = position = role chip");
  assert.equal(memberMeta(a({ department: "IT", position: "IT" })), "IT");
  assert.equal(memberMeta(a({ department: "Sales", position: "Sales Executive" })), "Sales · Sales Executive");
  assert.equal(memberMeta(a({ department: "Sales", position: "sales" })), "Sales", "case-insensitive");
  assert.equal(memberMeta(a({ department: " ", position: "" })), "");
  assert.equal(memberMeta(a({ department: "", position: "Planner" })), "Planner");
  // the permission information is never removed
  assert.ok(roleChip("SUPER_ADMIN").length > 0);
  assert.equal(roleChip(""), "No role");
  const kit = read("src/pages/m/screens/usermgmt/um-kit.tsx");
  assert.match(kit, /<Badge l=\{roleChip\(a\.role\)\} tone="brand" \/>/);
  assert.match(kit, /meta=\{memberMeta\(a\)\}/);
  // the detail screen keeps its labelled Department / Position rows
  assert.match(read("src/pages/m/screens/usermgmt/AccountDetailScreen.tsx"), /k: "Department", v: a\.department/);
});

// ---- B12-7 sign-out -----------------------------------------------------------------------------------------------
test("sign-out: only a server answer signs out; a failure keeps the user signed in with a retry", async () => {
  const resp = (status) => async () => ({ ok: status >= 200 && status < 300, status });
  assert.equal(await requestServerSignOut(resp(200)), "signed-out");
  assert.equal(await requestServerSignOut(resp(401)), "signed-out", "no live session left to end");
  assert.equal(await requestServerSignOut(resp(500)), "failed");
  assert.equal(await requestServerSignOut(resp(403)), "failed");
  assert.equal(await requestServerSignOut(async () => { throw new TypeError("network"); }), "failed");
  const calls = [];
  await requestServerSignOut(async (url, init) => { calls.push([url, init?.method]); return { ok: true, status: 200 }; });
  assert.deepEqual(calls, [["/api/auth/logout", "POST"]]);

  const sheet = read("src/pages/m/components/SignOutSheet.tsx");
  assert.match(sheet, /if \(outcome === "signed-out"\) finishLocalSignOut\(\);\s*else setPhase\("failed"\)/, "failure does not clear local auth");
  assert.match(sheet, /you’re still signed in and your session is still active/);
  assert.match(sheet, /Try again/);
  assert.match(sheet, /server session could not be ended/, "device-only sign-out says the server session stays");
  assert.match(sheet, /Sign out on this device only/);
  const data = read("src/pages/m/components/module-menu-data.ts");
  assert.doesNotMatch(data, /handleSignOut/);
  for (const f of ["NavDrawer", "ModuleMenu"]) assert.match(read(`src/pages/m/components/${f}.tsx`), /useSignOut\(\)/, f);
});

// ---- B12-8 login redirect (+ desktop regression) ------------------------------------------------------------------
test("safeNextPath: in-app absolute paths only", () => {
  for (const ok of ["/dashboard", "/dashboard?tab=operations", "/m/sales/so-1", "/sales/SO-2611-001?x=1#a", "/m", "/it-support?ticket=HK-0001"]) assert.equal(safeNextPath(ok), ok, ok);
  for (const bad of ["//evil.com", "//evil.com/x", "/\\evil.com", "\\\\evil.com", "https://evil.com", "http://x", "javascript:alert(1)", "data:text/html,x", "evil.com", "", "  ", "/a\\b", "/a\r\nSet-Cookie: x", "/a\tb", "/a\u0000b", "/../etc", "/a/../b", "/a/%2e%2e/b", "/%", "/login", "/login?next=/x", "/api/users", "/api/mcp/oauth/authorize", `/${"a".repeat(3000)}`]) {
    assert.equal(safeNextPath(bad), null, JSON.stringify(bad).slice(0, 50));
  }
  for (const nonString of [null, undefined, 5, {}, [], true]) assert.equal(safeNextPath(nonString), null);
  assert.equal(safeNextPath("  /dashboard  "), "/dashboard", "trimmed");
});

test("safeNextPath: the AI Connector authorize step is the one server route a login may follow", () => {
  const u = "/api/mcp/oauth/authorize?client_id=x&redirect_uri=https%3A%2F%2Fa.b%2Fcb&state=1";
  assert.equal(safeNextPath(u), u);
  assert.equal(needsFullLoad(u), true);
  assert.equal(needsFullLoad("/dashboard"), false);
  assert.equal(safeNextPath("/api/mcp/oauth/other?x=1"), null);
});

test("desktop login regression: same order, same targets, same default", () => {
  // 1. location.state.from wins over ?next=
  assert.equal(explicitLoginTarget("/sales/so-9?tab=lines", "?next=%2Fdashboard"), "/sales/so-9?tab=lines");
  // 2. ?next= (what the api-client 401 handler writes: encodeURIComponent(pathname + search))
  assert.equal(explicitLoginTarget(undefined, `?next=${encodeURIComponent("/inventory/rm?q=a b&page=2")}`), "/inventory/rm?q=a b&page=2");
  assert.equal(explicitLoginTarget(undefined, `?next=${encodeURIComponent("/m/sales/so-1")}`), "/m/sales/so-1");
  // 3. nothing → "" → the server-resolved landing page, exactly as before
  assert.equal(explicitLoginTarget(undefined, ""), "");
  assert.equal(explicitLoginTarget(null, "?other=1"), "");
  // an unsafe value is skipped and the next source is tried; nothing safe left → landing page
  assert.equal(explicitLoginTarget("//evil.com", "?next=%2Fdashboard"), "/dashboard");
  assert.equal(explicitLoginTarget("https://evil.com", ""), "");
  assert.equal(explicitLoginTarget(undefined, "?next=https%3A%2F%2Fevil.com"), "");
  assert.equal(explicitLoginTarget(undefined, "?next=%2F%2Fevil.com"), "");
  // the api-client 401 handler builds next from the current location, which always passes
  for (const here of ["/dashboard", "/sales?status=open&q=%E4%B8%AD", "/m/employees/e-1", "/finance/invoices?page=3"]) {
    assert.equal(explicitLoginTarget(undefined, `?next=${encodeURIComponent(here)}`), here, here);
  }
  const login = read("src/pages/login.tsx");
  assert.match(login, /return explicitLoginTarget\(state\?\.from, location\.search\);/);
  assert.match(login, /if \(needsFullLoad\(to\)\) \{\s*window\.location\.assign\(to\);\s*return;\s*\}\s*navigate\(to, \{ replace: true \}\);/);
  assert.match(login, /const explicit = getRedirectTarget\(\);\s*if \(explicit\) return explicit;/, "landingPage order unchanged");
  assert.match(read("src/lib/api-client.ts"), /window\.location\.href = `\/login\?next=\$\{encodeURIComponent\(intended\)\}`/, "401 handler unchanged");
  assert.match(read("src/components/RequireAuth.tsx"), /state=\{\{ from: location\.pathname \+ location\.search \}\}/);
});

// ---- D12-1 daily-target dialog ------------------------------------------------------------------------------------
test("daily-target dialog: phone Home only, desktop layout unchanged, ack scoped to user + day", () => {
  const layout = read("src/pages/m/MobileLayout.tsx");
  assert.equal((layout.match(/<MissedTargetAlert \/>/g) ?? []).length, 1, "mounted once on the phone shell");
  assert.match(layout, /<Route path="\/" element=\{<><DashboardRoute \/><MissedTargetAlert \/><\/>\} \/>/);
  assert.doesNotMatch(layout, /<NavDrawerProvider value=\{drawer\}>\s*<MissedTargetAlert/);
  assert.match(read("src/layouts/DashboardLayout.tsx"), /<MissedTargetAlert \/>/, "desktop still mounts it");
  const alert = read("src/pages/dashboards/MissedTargetAlert.tsx");
  assert.match(alert, /"\/api\/dashboard\/overview\/missed-target\/seen"/, "the seen write is unchanged");
  assert.match(alert, /body: JSON\.stringify\(\{ day: alert\.day \}\)/);
  assert.match(alert, /markAcked\(getCurrentUser\(\)\?\.id, alert\.day\);\s*void fetch/);
  assert.match(alert, /no backdrop dismiss|No backdrop dismiss/i);

  resetAcked();
  assert.equal(isAcked("u1", "2026-12-07"), false);
  markAcked("u1", "2026-12-07");
  assert.equal(isAcked("u1", "2026-12-07"), true);
  assert.equal(isAcked("u2", "2026-12-07"), false, "another user on the same tab still sees it");
  assert.equal(isAcked("u1", "2026-12-08"), false, "tomorrow's alert is a new alert");
  assert.notEqual(ackKey("u1", "d"), ackKey(null, "d"));
  assert.equal(isAcked(undefined, "2026-12-07"), false);
  resetAcked();
});

// ---- B12-12 /finance notification ---------------------------------------------------------------------------------
test("notifications: /finance opens the phone Finance screen; the rest is unchanged", () => {
  assert.equal(toMobilePath("/finance"), "/m/finance");
  assert.equal(toMobilePath("/finance/"), "/m/finance");
  assert.equal(toMobilePath("/finance/invoices"), "/m/invoices", "existing rule keeps winning");
  assert.equal(toMobilePath("/finance/unknown-report"), null, "no guessing for other finance pages");
  assert.equal(toMobilePath("/quality"), null);
  assert.equal(toMobilePath("/settings/ai-connector"), null);
  assert.equal(toMobilePath(""), null);
  assert.equal(toMobilePath("//evil.com/finance"), null);
  assert.equal(toMobilePath("/sales/SO-1"), "/m/sales/SO-1");
  assert.equal(toMobilePath("/production?po=po-7"), "/m/production/po-7");
  assert.equal(toMobilePath("/m/finance"), "/m/finance", "a stored phone link to Finance is accepted");
  assert.equal(phoneTargetForDesktopPath("/finance", ""), "/m/finance");
  // tapping still marks read first and does not check the result (unchanged)
  assert.match(read("src/pages/m/screens/UpdatesScreen.tsx"), /markRead/);
});

// ── Touch targets (B12-13) ─────────────────────────────────────────────────

test("touch targets: one stylesheet grows the HIT area to 44px with an ::after, never the drawn control", () => {
  const css = readFileSync(new URL("../src/pages/m/touch-targets.css", import.meta.url), "utf8");
  for (const sel of [".m-hit-row > button", ".m-hit-seg > button", ".m-hit"]) {
    assert.ok(css.includes(sel), `${sel} selector`);
  }
  assert.match(css, /::after/);
  assert.match(css, /calc\(\(100% - 44px\) \/ 2\)/, "growth is (44 - size) / 2 per side");
  assert.match(css, /min\(0px,/, "a control already >= 44 is never shrunk");
  assert.doesNotMatch(css, /(^|[^-])(height|min-height|padding|margin)\s*:\s*44px/m, "no layout property is forced to 44px");
  const layout = readFileSync(new URL("../src/pages/m/MobileLayout.tsx", import.meta.url), "utf8");
  assert.match(layout, /import "\.\/touch-targets\.css"/);
  const rows = readFileSync(new URL("../src/pages/m/lib/control-styles.ts", import.meta.url), "utf8");
  assert.match(rows, /CHIP_ROW_CLASS = "[^"]*m-hit-row"/);
  assert.match(readFileSync(new URL("../src/pages/m/components/SegmentedSwitch.tsx", import.meta.url), "utf8"), /m-hit-seg/);
});

// ── WIP → Production Order and direct links (owner review 2026-12-08) ───────

test("WIP → Production Order → Back: pushed (not replaced), both screens use the shared Back", () => {
  const wip = readFileSync(new URL("../src/pages/m/screens/inventory/WipDetail.tsx", import.meta.url), "utf8");
  assert.match(wip, /navigate\(`\/m\/production\/\$\{encodeURIComponent\(id\)\}`\)/, "plain push, so the WIP stays one step back");
  assert.doesNotMatch(wip, /\/m\/production\/[^`]*`,\s*\{\s*replace/, "never replaces the WIP entry");
  const po = readFileSync(new URL("../src/pages/m/screens/ProductionDetailScreen.tsx", import.meta.url), "utf8");
  assert.match(po, /const goBack = useBack\(\)/);
  assert.match(po, /onBack=\{\(\) => goBack\(\)\}/);
  const inv = readFileSync(new URL("../src/pages/m/screens/inventory/inv-data.ts", import.meta.url), "utf8");
  assert.match(inv, /useSharedBack\("\/m\/inventory"\)/, "WIP detail Back falls back to the Inventory list");
});

test("direct links: every cold start lands on the module list, never leaves the app", () => {
  for (const [at, to] of [
    ["/m/production/po-1", "/m/production"],
    ["/m/inventory/wip/w-1", "/m/inventory"],
    ["/m/inventory/rm/r-1", "/m/inventory"],
    ["/m/sales/so-1/item/3", "/m/sales/so-1"],
  ]) {
    assert.deepEqual(resolveBack({ idx: 0, previousPath: null, pathname: at }), { kind: "replace", to }, at);
    // arrived from a desktop page that redirected forward (previous entry is not /m)
    assert.deepEqual(resolveBack({ idx: 2, previousPath: "/production", pathname: at }), { kind: "replace", to }, `${at} after a desktop redirect`);
  }
});

test("/m/payslips list redirects to Employees > Payroll; the payslip detail route is kept", () => {
  const layout = readFileSync(new URL("../src/pages/m/MobileLayout.tsx", import.meta.url), "utf8");
  assert.match(layout, /cfg\.slug === "payslips" \? <Navigate to="\/m\/employees\?section=payroll" replace \/> : L1/);
  assert.match(layout, /path=\{`\$\{cfg\.slug\}\/:id`\}/, "/m/payslips/:id still comes from the module route");
  const emp = readFileSync(new URL("../src/pages/m/screens/employees/EmployeesRoute.tsx", import.meta.url), "utf8");
  assert.match(emp, /params\.get\("section"\)/);
  const sec = readFileSync(new URL("../src/pages/m/screens/employees/employees-sections.ts", import.meta.url), "utf8");
  assert.match(sec, /key: "payroll"/);
});
