// ---------------------------------------------------------------------------
// dept-eff-allowance-screens.mjs — screenshots of the department efficiency
// allowance on the local dev server, with every /api call answered from
// made-up demo data. Nothing reaches a real backend or database.
//
//   node --import tsx/esm scripts/demo/dept-eff-allowance-screens.mjs <outDir> [baseUrl]
//
// Needs PLAYWRIGHT_MODULE (path to playwright's index.mjs) and CHROME_PATH,
// because the repo does not depend on Playwright.
// ---------------------------------------------------------------------------
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const [outDir, base = "http://localhost:5199"] = process.argv.slice(2);
mkdirSync(resolve(outDir), { recursive: true });
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const { generatePayslipHTML } = await import(pathToFileURL(resolve("src/lib/generate-payslip-pdf.ts")).href);

const depts = [
  { id: "d1", code: "FAB_CUT", name: "Fabric Cutting", shortName: "Cut", sequence: 1, color: "#6B5C32", workingHoursPerDay: 9, isProduction: true },
  { id: "d2", code: "UPHOLSTERY", name: "Upholstery", shortName: "Uph", sequence: 5, color: "#3B6D11", workingHoursPerDay: 9, isProduction: true },
];
const w = (id, empNo, name, dept, extra = {}) => ({
  id, empNo, name, departmentId: dept === "UPHOLSTERY" ? "d2" : "d1", departmentCode: dept, departmentCodes: [dept],
  categories: [], position: "Operator", phone: "", status: "ACTIVE", basicSalarySen: 200000,
  workingHoursPerDay: 9, workingDaysPerMonth: 26, otMultiplier: 1.5, epfEnabled: true, socsoEnabled: true,
  eisEnabled: true, pcbEnabled: false, joinDate: "2025-03-01", icNumber: "", passportNumber: "", nationality: "Malaysian",
  resignedAt: "", efficiencyAllowanceSen: 10000, efficiencyThresholdPct: 100, leadershipAllowanceSen: 0,
  deptEfficiencyAllowanceSen: 0, deptEfficiencyThresholdPct: 0, paymentMethod: "TRANSFER", bankName: "", bankAccount: "",
  ...extra,
});
const workers = [
  w("W1", "E001", "Ahmad Faiz", "UPHOLSTERY", { deptEfficiencyAllowanceSen: 15000, deptEfficiencyThresholdPct: 90 }),
  w("W2", "E002", "Bala Kumar", "UPHOLSTERY", { deptEfficiencyAllowanceSen: 15000, deptEfficiencyThresholdPct: 90 }),
  w("W3", "E003", "Chong Wei", "UPHOLSTERY", { deptEfficiencyAllowanceSen: 15000, deptEfficiencyThresholdPct: 90 }),
  w("W4", "E004", "Imran Shah", "FAB_CUT"),
  w("W5", "E005", "Jasmin Tan", "FAB_CUT", { deptEfficiencyAllowanceSen: 10000, deptEfficiencyThresholdPct: 95 }),
];
const workerPay = {
  current: {
    period: "2026-12", workedDays: 22, absentDays: 0, otMinutes: 240, fullSalarySen: 200000, absenceDeductionSen: 0,
    shortHourDeductionSen: 0, basicEarnedSen: 200000, otSen: 5130, efficiencyAllowanceSen: 10000,
    leadershipAllowanceSen: 0, deptEfficiencyAllowanceSen: 15000, estimatedGrossSen: 200000 + 5130 + 10000 + 15000,
    absentDates: [], otDays: [{ date: "2026-12-12", hours: 4 }], lateDays: [], payslipStatus: "NONE", payMode: "MONTHLY",
    dailyRateSen: 0, advanceSen: 0, pieceWagesSen: 0,
  },
  history: [],
};

function answer(url) {
  const p = new URL(url).pathname;
  // Super Admin: the permissions endpoint's "allow everything" sentinel.
  if (p === "/api/auth/me/permissions") return { success: true, role: "SUPER_ADMIN", permissions: ["*"] };
  if (p === "/api/workers") return { success: true, data: workers, total: workers.length };
  if (p === "/api/departments") return { success: true, data: depts };
  if (p === "/api/worker/payslips") return { success: true, data: workerPay };
  if (p.startsWith("/api/worker/me")) return { success: true, data: { id: "W1", empNo: "E001", name: "Ahmad Faiz", departmentCode: "UPHOLSTERY" } };
  return { success: true, data: [] };
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
const owner = { id: "u-admin", email: "owner@example.com", displayName: "Owner", role: "SUPER_ADMIN", orgId: "hookka" };
const visibleCols = ["empNo", "name", "departmentCode", "position", "efficiencyAllowanceSen", "efficiencyThresholdPct", "deptEfficiencyAllowanceSen", "deptEfficiencyThresholdPct", "status"];

async function session(viewport, worker = false) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  await ctx.addInitScript(({ u, cols, isWorker }) => {
    try {
      sessionStorage.setItem("hookka_auth", JSON.stringify({ user: u }));
      localStorage.setItem("datagrid-cols-employees-master-owner@example.com", JSON.stringify(cols));
      if (isWorker) {
        localStorage.setItem("hookka.worker.token", "demo-token");
        localStorage.setItem("hookka.worker.me", JSON.stringify({ id: "W1", empNo: "E001", name: "Ahmad Faiz", departmentCode: "UPHOLSTERY" }));
      }
    } catch { /* ignore */ }
  }, { u: owner, cols: visibleCols, isWorker: worker });
  // Only the backend's /api/*, never Vite's own /src/api/* modules.
  await ctx.route((u) => u.pathname.startsWith("/api/"), (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(answer(route.request().url())) }),
  );
  return ctx.newPage();
}
// A viewport capture, not fullPage: the app's fixed sidebar only paints inside
// the first viewport on a full-page capture, which drew a displaced black bar.
const shot = async (page, name) => {
  await page.waitForTimeout(700);
  await page.screenshot({ path: join(outDir, `${name}.png`) });
  console.log("saved", name);
};

for (const [label, vp] of [["desktop", { width: 1366, height: 1000 }], ["phone", { width: 390, height: 1100 }]]) {
  const page = await session(vp);
  await page.goto(`${base}/employees`, { waitUntil: "networkidle" });
  await page.getByText("Employee Master", { exact: false }).first().click();
  await page.getByText("Ahmad Faiz").first().waitFor();
  await shot(page, `${label}-1-employee-master-columns`);
  await page.getByText("Ahmad Faiz").first().click();
  const field = page.getByText("Dept eff. allowance (RM)", { exact: true }).filter({ visible: true }).first();
  await field.waitFor();
  await field.scrollIntoViewIfNeeded();
  await shot(page, `${label}-2-employee-drawer`);
  await page.context().close();

  const wp = await session(vp, true);
  await wp.goto(`${base}/worker/pay`, { waitUntil: "networkidle" });
  const row = wp.getByText("Department efficiency allowance").filter({ visible: true }).first();
  await row.waitFor();
  await row.scrollIntoViewIfNeeded();
  await shot(wp, `${label}-3-worker-pay-estimate`);
  await wp.context().close();
}

// The printed payslip (office print and worker phone): RM 100 efficiency +
// RM 150 department efficiency = RM 250 in the Allowance line; EPF on basic only.
const slip = {
  id: "PS-2611-001", employeeId: "W1", employeeName: "Ahmad Faiz", employeeNo: "E001", departmentCode: "UPHOLSTERY",
  period: "2026-11", basicSalary: 200000, workingDays: 26, absentDays: 0, absenceDeductionSen: 0,
  otWeekdayHours: 4, otSundayHours: 0, otPHHours: 0, hourlyRate: 855, otWeekdayAmount: 5130, otSundayAmount: 0,
  otPHAmount: 0, totalOT: 5130, allowances: 25000, grossPay: 230130, epfEmployee: 22000, epfEmployer: 26000,
  socsoEmployee: 995, socsoEmployer: 3475, eisEmployee: 395, eisEmployer: 395, pcb: 0, pcbStatus: "ZERO_PROVEN",
  totalDeductions: 23390, netPay: 206740, bankAccount: "", paymentMethod: "CASH", bankName: "", status: "APPROVED",
  absentDates: [], otDays: [{ date: "2026-11-12", hours: 4 }], lateDays: [],
};
const html = resolve(outDir, "payslip-demo.tmp.html");
writeFileSync(html, generatePayslipHTML(slip));
for (const [label, vp] of [["desktop", { width: 1366, height: 900 }], ["phone", { width: 390, height: 844 }]]) {
  const p = await (await browser.newContext({ viewport: vp })).newPage();
  await p.goto(pathToFileURL(html).href);
  await p.waitForTimeout(400);
  await p.screenshot({ path: join(outDir, `${label}-4-payslip-allowance.png`), fullPage: true });
  console.log("saved", `${label}-4-payslip-allowance`);
}
await browser.close();
