// ---------------------------------------------------------------------------
// ai-connector-ui.test.mjs — Settings › AI Connector, redesigned 2026-12-16
// from Claude Design Main.dc.html: header chips, four tabs (Approvals · AI
// permissions · Connect · Activity), Approve all / Reject all with an inline
// confirm, the status filter, presets and Off / Normal / + High-risk per
// module, the phone approvals screen and badges. Every section of the earlier
// page must still be reachable.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p) => readFileSync(resolve(process.cwd(), p), "utf8").replace(/\r\n/g, "\n");
const page = read("src/pages/settings/AiConnector.tsx");
const perms = read("src/pages/settings/AiConnectorModules.tsx");
const approvals = read("src/pages/settings/AiConnectorApprovals.tsx");
const hook = read("src/pages/settings/useAiApprovals.ts");
const badge = read("src/components/layout/ai-approvals-badge.tsx");
const count = read("src/lib/use-ai-approvals-count.ts");
const topbar = read("src/components/layout/topbar.tsx");
const sidebar = read("src/components/layout/sidebar.tsx");
const phone = read("src/pages/m/screens/AiApprovalsScreen.tsx");
const mBadge = read("src/pages/m/components/AiApprovalsMobileBadge.tsx");
const mHeader = read("src/pages/m/components/MobileHeader.tsx");
const mLayout = read("src/pages/m/MobileLayout.tsx");
const lib = await import("../src/lib/ai-approvals.ts");

test("header: two status chips — AI changes on / Read-only, and modules (staff: the ones they can change)", () => {
  assert.match(page, /\{mainOn \? "AI changes on" : "Read-only"\}/);
  assert.match(page, /modules can change`/);
  assert.match(page, /`You can change: \$\{\(me\.myChangeModules \?\? \[\]\)\.map\(niceModule\)\.join\(", "\)\}`/);
});

test("tabs: Approvals · AI permissions (Super Admin only) · Connect · Activity, with a count bubble on Approvals", () => {
  assert.match(page, /\[\["approvals", "Approvals"\], \["perms", "AI permissions"\], \["connect", "Connect"\], \["activity", "Activity"\]\]/);
  assert.match(page, /\.filter\(\(\[k\]\) => admin \|\| k !== "perms"\)/);
  assert.match(page, /role="tablist"/);
  assert.match(page, /k === "approvals" && waitingCount > 0/);
  // #ai-approvals (the AI's link, the top-bar badge) opens the Approvals tab; a phone goes to /m
  assert.match(page, /approvals: "#ai-approvals"/);
  assert.match(page, /window\.location\.hash === "#ai-approvals" && isPhoneViewport\(\)\) navigate\(AI_APPROVALS_MOBILE_HREF/);
  assert.match(page, /if \(location\.hash\) setTabState\(tabFromHash\(location\.hash\)\);/);
});

test("approvals: tag, meta, title, before → after, collapsed 'Exactly what runs', Reject / Approve", () => {
  assert.match(approvals, /\{high && <span[^>]*>HIGH<\/span>\}/);
  assert.match(approvals, /pairs\.map\(\(p, i\) => <PairLine/);
  assert.match(approvals, /line-through">\{niceValue\(p\.before, false, p\.field\)\}/);
  assert.match(approvals, /<summary[^>]*>Everything that is sent<\/summary>/);
  assert.match(approvals, /onDecide\(r\.id, "reject"\)/);
  assert.match(approvals, /onDecide\(r\.id, "approve"\)/);
  assert.match(approvals, /id="ai-approvals"/);
});

test("approvals: Approve all / Reject all only when more than one waits, each behind an inline confirm with counts", () => {
  assert.match(approvals, /\{!everyone && modWaiting\.length > 1 && filter === "waiting" && \(/);
  assert.match(approvals, /`Approve all \(\$\{targetCount\}\)`/);
  assert.match(approvals, /role="alertdialog" aria-label="Confirm approve all"/);
  assert.match(approvals, /role="alertdialog" aria-label="Confirm reject all"/);
  assert.match(approvals, /approveAllText\(targetCount, highCount\)/);
  assert.equal(lib.approveAllText(3, 2), "Approve 3 changes at once? 2 of them are high-risk. They run straight away, one after another, and each is logged.");
  assert.match(lib.rejectAllText(2, 1), /Reject 2 changes \(1 high-risk\)/);
  // server-side, own rows; the box lists the ones that did not go through (the rest are counted)
  assert.match(hook, /"\/api\/mcp-admin\/me\/approvals\/bulk", \{ method: "POST", body: JSON\.stringify\(\{ action: what, ids: \[id\] \}\) \}/);
  assert.match(approvals, /\.filter\(\(b\) => !b\.ok\)\s*\.map\(\(b\) =>/);
});

test("approvals: status filter Waiting (default) / Done / Rejected / Expired", () => {
  assert.match(approvals, /useState<ApprovalFilter>\("waiting"\)/);
  assert.deepEqual(lib.APPROVAL_FILTERS.map((f) => f.label), ["Waiting", "Done", "Rejected", "Expired"]);
  assert.equal(lib.inFilter("approved", "done"), true);
  assert.equal(lib.inFilter("failed", "done"), true);
  assert.equal(lib.inFilter("rejected", "done"), false);
  assert.equal(lib.inFilter("expired", "expired"), true);
  assert.match(approvals, /All done — nothing waiting for you\./);
});

test("AI permissions: presets with Current / Custom and a Full-access confirm; main switch dims the modules", () => {
  assert.deepEqual(lib.PRESETS.map((p) => p.name), ["Read-only", "Everyday", "Full access"]);
  assert.match(perms, /p\.key === "full" \? setConfirmFull\(true\) : onPreset\(p\.key\)/);
  assert.match(perms, /role="alertdialog" aria-label="Confirm full access"/);
  assert.match(perms, /plan\.preset === "custom"/);
  assert.match(perms, /Current/);
  assert.match(perms, /\$\{plan\.main \? "" : "opacity-45"\}/);
  assert.match(perms, /label="Allow AI to make changes \(main switch\)"/);
});

test("AI permissions: Off / Normal / + High-risk per module, All off / All Normal / All + High-risk per group, search kept", () => {
  for (const l of ['label="Off"', 'label="Normal"', 'label="+ High-risk"']) assert.ok(perms.includes(l), l);
  assert.match(perms, /no high-risk/);
  for (const l of ["All off", "All Normal", "All + High-risk"]) assert.ok(perms.includes(l), l);
  assert.match(perms, /placeholder="e\.g\. Invoices"/);
  assert.match(perms, /Only modules that are on/);
  // one call for every change
  assert.match(page, /api\("\/api\/mcp-admin\/admin\/switches", \{ method: "POST", body: JSON\.stringify\(body\) \}\)/);
  assert.ok(!/Built-in actions/.test(page + perms), "the separate Built-in actions section is gone");
});

test("Connect: how-to, URL + Copy, my apps, request access; Super Admin: access requests, connected people + Disconnect, allowed list", () => {
  const connect = page.slice(page.indexOf('shownTab === "connect"'), page.indexOf('shownTab === "activity"'));
  for (const s of ["<HowTo url={url} />", "Copy", "My connected apps", "Request access", "<AiBriefSettings />", "Access requests (", "Turn on for someone without a request", "Connected people", "/api/mcp-admin/admin/revoke", "Allowed to connect", "Remove access for"]) {
    assert.ok(connect.includes(s), s);
  }
  assert.match(connect, /\{admin && ov && \(\s*<section id="approve"/);
});

test("Activity: AI changes (own / everyone's), Wrong answers, Usage & checks (Super Admin: stats, speed, leak check, no-guide)", () => {
  const act = page.slice(page.indexOf('shownTab === "activity"'));
  assert.match(page, /\[\["changes", "AI changes"\], \["wrong", "Wrong answers"\], \["usage", "Usage & checks"\]\]/);
  assert.match(page, /\.filter\(\(\[k\]\) => admin \|\| k !== "usage"\)/);
  assert.match(act, /<CallsTable calls=\{admin && ov \? ov\.calls : me\.calls\} showWho=\{admin\} \/>/);
  assert.match(act, /"\/api\/mcp-admin\/me\/wrong-answers"|Wrong answers reported/);
  assert.match(page, /api<\{ rows: WrongAnswer\[\] \}>\("\/api\/mcp-admin\/me\/wrong-answers"\)/);
  for (const s of ['"Allowed to connect"', '"Connected now"', '"Questions today"', '"Refused (no permission)"', "<LatencyCard", "<LeakCheck people={ov.allowed} />", "Questions with no guide yet"]) {
    assert.ok(act.includes(s), s);
  }
});

test("top bar + sidebar: badge (hidden at 0, phone → /m) and the menu link for every login", () => {
  assert.match(topbar, /<AiApprovalsBadge \/>/);
  assert.match(badge, /to=\{isPhoneViewport\(\) \? AI_APPROVALS_MOBILE_HREF : AI_APPROVALS_HREF\}/);
  assert.match(badge, /if \(waiting <= 0\) return null;/);
  assert.match(count, /useShellBadges\(\)\.aiApprovals/);
  assert.match(read("src/lib/shell-badges.ts"), /addEventListener\(AI_APPROVALS_CHANGED, onApproval\)/);
  assert.match(sidebar, /href === "\/settings\/ai-connector" \|\| isNavAllowed\(href\)/);
});

test("phone: /m/ai-approvals with before → after first and big buttons; header badge with the count", () => {
  assert.match(mLayout, /<Route path="ai-approvals" element=\{<AiApprovalsScreen \/>\} \/>/);
  assert.match(phone, /Waiting for your approval/);
  assert.match(read("src/pages/m/components/PhoneChange.tsx"), /textDecoration: "line-through"/);
  assert.match(phone, /height: 44, borderRadius: 14/);
  assert.ok(phone.indexOf("<PhoneChange") < phone.indexOf('onDecide(r.id, "approve")'), "before / after come before the buttons");
  assert.match(mHeader, /<AiApprovalsMobileBadge \/>/);
  assert.match(mBadge, /navigate\(AI_APPROVALS_MOBILE_HREF\)/);
  assert.match(mBadge, /if \(waiting <= 0\) return null;/);
  assert.equal(lib.AI_APPROVALS_MOBILE_HREF, "/m/ai-approvals");
});

test("Activity › AI changes: Undo with an inline confirm, and the row states (PR B)", () => {
  const changes = read("src/pages/settings/AiConnectorChanges.tsx");
  assert.match(page, /\{shownSub === "changes" && <AiConnectorChanges admin=\{admin\} who=\{who\} \/>\}/);
  assert.match(changes, /Undo works for 7 days\. It records a reverse change; nothing is deleted\./);
  assert.match(changes, /\{c\.canUndo && asking !== c\.id && \(/);
  assert.match(changes, /role="alertdialog" aria-label="Confirm undo"/);
  assert.match(changes, /Put it back to \{c\.putBack \|\| "what it was"\}\?/);
  assert.match(changes, /Undo change/);
  for (const l of ["Undo window passed", "Undo waiting for your Approve", "Can't undo automatically", "Undone"]) assert.ok(changes.includes(`"${l}"`), l);
  assert.match(changes, /\/api\/mcp-admin\/me\/ai-changes\/\$\{encodeURIComponent\(id\)\}\/undo/);
  // the undo lands in Approvals at once
  assert.match(changes, /window\.dispatchEvent\(new Event\(AI_APPROVALS_CHANGED\)\)/);
  assert.match(hook, /window\.addEventListener\(AI_APPROVALS_CHANGED, on\)/);
});

test("bulk change card: every row before -> after, Excel download, per-row results (PR E)", async () => {
  const preview = read("src/pages/settings/AiConnectorBulkPreview.tsx");
  assert.match(approvals, /\{bulkRows > 0 && <AiConnectorBulkPreview title=\{r\.title\} rows=\{bulkRows\} pairs=\{pairs\} results=\{r\.rowResults\}/);
  assert.match(preview, /data-testid="ai-bulk-running"/, "a bulk still running or stopped part way says how many rows have run");
  assert.match(read("src/lib/ai-approvals.ts"), /state === "approved" \|\| state === "failed" \|\| state === "running" \|\| state === "interrupted"/);
  assert.match(preview, /Download Excel/);
  assert.match(preview, /downloadBulkExcel\(title, pairs, res\)/);
  for (const f of ["AiApprovalsScreen", "AiApprovalsPast"]) assert.match(read(`src/pages/m/screens/${f}.tsx`), /<AiConnectorBulkPreview phone /, "a phone shows every row without scrolling sideways");
  assert.match(preview, /line-through">\{hasBefore\(p\.before\) \? plainDates\(niceValue\(p\.before, false, p\.field\)\) : ""\}/);
  const xl = await import("../src/lib/ai-approvals-excel.ts");
  const pairs = [
    { doc: "SO-1", field: "customerDeliveryDate", before: "2026-12-20", after: "2026-12-30" },
    { doc: "SC-4", field: "status", before: "OPEN", after: "IN_PROGRESS" },
  ];
  assert.deepEqual(xl.bulkSheetRows(pairs), [["#", "Record", "Field", "Before", "After"], [1, "SO-1", "customerDeliveryDate", "2026-12-20", "2026-12-30"], [2, "SC-4", "status", "OPEN", "IN_PROGRESS"]]);
  const withResults = xl.bulkSheetRows(pairs, [{ row: 1, record: "SO-1", ok: true, text: "Done" }, { row: 2, record: "SC-4", ok: false, text: "Not done — changed after you saw it" }]);
  assert.deepEqual(withResults[0].at(-1), "Result");
  assert.deepEqual(withResults.slice(1).map((r) => r.at(-1)), ["Done", "Not done — changed after you saw it"]);
  assert.match(read("src/lib/ai-approvals-excel.ts"), /await import\("xlsx"\)/, "xlsx loads only on download");
});
