// Screens show words, not stored codes. These counts are zero, or a list that may only shrink.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const walk = (d) =>
  readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(`${d}/${e.name}`) : /\.tsx?$/.test(e.name) ? [`${d}/${e.name}`] : [],
  );
const read = (files) => files.map((f) => [f, readFileSync(f, "utf8")]);
const FILES = read([...walk("src/pages"), ...walk("src/components")]);

function check(pattern, allowed, advice, files = FILES) {
  const over = [];
  for (const [file, src] of files) {
    const n = [...src.matchAll(pattern)].length;
    if (n > (allowed[file] ?? 0)) over.push(`${file}: ${n} (allowed ${allowed[file] ?? 0})`);
  }
  assert.deepEqual(over, [], advice);
}

test("no screen builds an HTTP code into a message", () => {
  check(/HTTP \$\{/g, {}, "use humanizeError({ status }) from @/lib/humanize-error");
});

test("no lib helper hands a screen an HTTP code", () => {
  check(
    /HTTP \$\{/g,
    {
      "src/lib/cached-fetch.ts": 1, // HttpError: screens get it through humanizeError
      "src/lib/key-probe.ts": 2, // IT-only health page
      "src/lib/kv-config.ts": 1, // save-error listeners: none show it
      "src/lib/scan-queue-client.ts": 2, // caught and logged
      "src/lib/so-original.ts": 2, // caught and logged
    },
    "use humanizeError({ status }) from ./humanize-error",
    read(walk("src/lib")),
  );
});

test("no stored status or department code is rendered as-is", () => {
  check(
    />\s*\{[A-Za-z_]\w*(?:\??\.\w+)*\??\.(?:status|departmentCode|deptCode)\}\s*</g,
    // IT-only health page: codes intended.
    { "src/pages/admin/health.tsx": 2 },
    "wrap it in statusLabel() / deptLabel() from @/lib/status-labels",
  );
});

test("no \\uXXXX escape sits in JSX text", () => {
  check(/>[^<>{}"'`;=()\n]*\\u[0-9a-fA-F]{4}/g, {}, "JSX text does not process escapes: type the character");
});

// What existed when the guard was written (compact and whole-ringgit formats).
const RM_BY_HAND = {
  "src/pages/accounting/index.tsx": 6,
  "src/pages/accounting/tabs/FxTab.tsx": 1,
  "src/pages/board-report/headlines.ts": 1,
  "src/pages/board-report/pages-business.tsx": 1,
  "src/pages/board-report/pages-finance.tsx": 1,
  "src/pages/dashboards/DashboardWidgets.tsx": 1,
  "src/pages/hookka-report-editions.tsx": 15,
  "src/pages/kpi/index.tsx": 4,
  "src/pages/m/lib/invoice-actions.ts": 1,
  "src/pages/m/screens/customers/customer-lib.ts": 1,
  "src/pages/m/screens/dashboard/dashboard-m-lib.ts": 2,
  "src/pages/m/screens/dashboard/emp-lib.ts": 3,
  "src/pages/m/screens/dashboard/home-lib.ts": 2,
  "src/pages/m/screens/dashboard/HomeOpsD.tsx": 1,
  "src/pages/m/screens/dashboard/HomeSalesA.tsx": 1,
  "src/pages/m/screens/dashboard/ScanSoSheet.tsx": 1,
  "src/pages/m/screens/Home.tsx": 1,
  "src/pages/m/screens/orders/sv-form-model.ts": 1,
  "src/pages/m/screens/rd/rd-lib.ts": 1,
  "src/pages/m/screens/scan/scan-fmt.ts": 1,
  "src/pages/m/screens/so/SoEditSheet.tsx": 1,
  "src/pages/m/screens/threepl/tpl-lib.ts": 1,
  "src/pages/procurement/pi.tsx": 2,
  "src/pages/products/costing.tsx": 1,
  "src/pages/worker/pay-card.tsx": 1,
  "src/pages/worker/pay.tsx": 1,
  "src/components/convert-from-po-modal.tsx": 1,
  "src/components/convert-to-pi-modal.tsx": 1,
  "src/components/from-source-modal.tsx": 1
};

test("no new hand-built RM amount", () => {
  check(/RM \$\{/g, RM_BY_HAND, "use formatCurrency(sen) from @/lib/utils");
});

// The sites the first sweep missed: a ratchet per file, since they are not all bare JSX.
test("the leftover sites show words", () => {
  const sites = {
    "src/pages/quality.tsx": [/>\{insp\.deptCode \|\| insp\.department\}</, /key: "department", label: "Dept", width: "120px" \}/],
    "src/pages/employees.tsx": [/<option key=\{s\} value=\{s\}>\{s\}<\/option>\s*\)\)\}\s*<\/select>\s*<select\s+value=\{filterWorker\}/],
    "src/pages/daily-report.tsx": [/\$\{(?:r|rows\[0\])\.departmentCode\}/],
    "src/pages/procurement/index.tsx": [/is \$\{po\.status\}/],
    "src/pages/sales/detail.tsx": [/\$\{j\.status\}/],
    "src/pages/announcements.tsx": [/\$\{w\.departmentCode\}/],
    "src/pages/kpi/index.tsx": [/>· \{[up]\.role\}</],
    "src/pages/planning/LeadTimeHistoryDialog.tsx": [/\$\{r\.deptCode\}/],
    "src/pages/production/index.tsx": [/\$\{draft\.deptCode\} JC/],
    "src/components/ui/purchase-lineage-bar.tsx": [/\(\$\{(?:item|i)\.status\}\)/, />· \{item\.status\}</],
  };
  const raw = Object.entries(sites).flatMap(([file, patterns]) => {
    const src = readFileSync(file, "utf8");
    return patterns.filter((p) => p.test(src)).map((p) => `${file}: ${p}`);
  });
  assert.deepEqual(raw, [], "use statusLabel() / deptLabel() from @/lib/status-labels");
  // The grid's value filter and Excel export read filterAccessor, not render.
  assert.match(readFileSync("src/pages/quality.tsx", "utf8"), /key: "department",[^\n]*filterAccessor: \(row\) => deptLabel\(row\.department\)/);
});
