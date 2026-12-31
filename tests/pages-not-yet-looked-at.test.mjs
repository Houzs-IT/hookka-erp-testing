// Office pages that had not been gone through: a list that did not load is not
// an empty list, typed input is not dropped unasked, "no answer" is not "not
// saved", and the date buttons use the Malaysia calendar.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const load = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const read = (p) => fs.readFileSync(p, "utf8").replace(/\r\n/g, "\n");

test("the date buttons give whole months and years", async () => {
  const { datePresetRange } = await load("src/lib/date-preset.ts");
  assert.deepEqual(datePresetRange("this-month", "2026-03-01"), { from: "2026-03-01", to: "2026-03-31" });
  assert.deepEqual(datePresetRange("last-month", "2026-03-15"), { from: "2026-02-01", to: "2026-02-28" });
  assert.deepEqual(datePresetRange("last-month", "2027-01-01"), { from: "2026-12-01", to: "2026-12-31" });
  assert.deepEqual(datePresetRange("this-year", "2026-12-31"), { from: "2026-01-01", to: "2026-12-31" });
  for (const p of ["src/pages/consignment/index.tsx", "src/pages/sales/index.tsx", "src/pages/procurement/index.tsx"]) {
    assert.match(read(p), /setUrlBatch\(datePresetRange\(preset\)\)/, p);
  }
});

test("a list that did not load says so", () => {
  const says = {
    "src/pages/invoices/e-invoice.tsx": 'LoadFailed what="The e-Invoices"',
    "src/pages/notifications.tsx": 'LoadFailed what="The notifications"',
    "src/pages/rd/maintenance.tsx": 'LoadFailed what="The team members"',
    "src/pages/maintenance/sofa-combos.tsx": 'LoadFailed what="The sofa combo rules"',
    "src/pages/component-kits/index.tsx": 'LoadFailed what="The component kits"',
    "src/pages/announcements.tsx": 'LoadFailed what="The announcements"',
    "src/pages/settings/Users.tsx": "error={listLoadError(usersResp, usersError)}",
    "src/pages/settings/organisations.tsx": 'LoadFailed what="The organisations"',
    "src/pages/accounting/tabs/PartyListTab.tsx": "{unread && <LoadFailed",
    "src/pages/accounting/tabs/AuditLogTab.tsx": "loading={rows === null && !failed}",
  };
  for (const [p, words] of Object.entries(says)) assert.ok(read(p).includes(words), p);
  assert.match(read("src/pages/consignment/return.tsx"), /loading \|\| loadFailed \? NO_FIGURE : summary\.noteCount/);
});

test("typed input is not dropped unasked", () => {
  for (const p of ["src/pages/announcements.tsx", "src/pages/component-kits/index.tsx", "src/pages/invoices/price-summary.tsx"]) {
    assert.match(read(p), /useNavGuard\(/, p);
  }
  const history = read("src/pages/maintenance/SofaComboHistoryDialog.tsx");
  assert.ok(history.includes("onMouseDown={guard.onBackdrop}"));
  assert.ok(!history.includes('bg-black/40"\n      onClick={onClose}'));
  // A refused line keeps the typed price beside its reason.
  assert.match(read("src/pages/invoices/price-summary.tsx"), /setDraft\(Object\.fromEntries\(Object\.keys\(errs\)/);
});

test("a save with no answer is not reported as not saved", () => {
  assert.ok(!read("src/pages/invoices/e-invoice.tsx").includes("the request could not be sent"));
  assert.ok(!read("src/pages/settings/organisations.tsx").includes("settings were not saved"));
  assert.ok(!read("src/pages/it-support/index.tsx").includes("Could not reach the server"));
  assert.match(read("src/pages/announcements.tsx"), /catch \(err\) \{[^}]*setError\(humanizeError\(err\)\)/);
});
