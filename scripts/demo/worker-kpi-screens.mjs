// ---------------------------------------------------------------------------
// worker-kpi-screens.mjs — screenshots of the worker-KPI screens on the local
// dev server. Every /api call is answered from the demo fixtures written by
// worker-kpi-fixtures.mjs (the real KPI routes over an in-memory demo DB), so
// nothing reaches a real backend or database.
//
//   node --import tsx/esm scripts/demo/worker-kpi-screens.mjs <fixturesDir> <outDir> [baseUrl]
//
// Needs PLAYWRIGHT_MODULE (path to playwright's index.mjs) and CHROME_PATH,
// because the repo does not depend on Playwright. Viewport captures, not
// full-page: the app's fixed sidebar only paints in the first viewport of a
// full-page capture.
// ---------------------------------------------------------------------------
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const [fixDir, outDir, base = "http://localhost:5231"] = process.argv.slice(2);
mkdirSync(resolve(outDir), { recursive: true });
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const { generatePayslipHTML } = await import(pathToFileURL(resolve("src/lib/generate-payslip-pdf.ts")).href);
const fx = (name) => JSON.parse(readFileSync(join(fixDir, `${name}.json`), "utf8"));

// ANN's live month on her phone: the running month's KPI payout so far.
const annPay = {
  current: {
    period: "2026-12", workedDays: 1, absentDays: 0, otMinutes: 0, fullSalarySen: 200000, absenceDeductionSen: 0,
    shortHourDeductionSen: 0, basicEarnedSen: 200000, otSen: 0, efficiencyAllowanceSen: 15000,
    leadershipAllowanceSen: 0, kpiAllowanceSen: 30000, estimatedGrossSen: 200000 + 15000 + 30000,
    absentDates: [], otDays: [], lateDays: [], payslipStatus: "NONE", payMode: "MONTHLY", dailyRateSen: 0,
    advanceSen: 0, pieceWagesSen: 0,
  },
  history: [],
};

function answer(url) {
  const p = new URL(url).pathname;
  if (p === "/api/auth/me/permissions") return { success: true, role: "SUPER_ADMIN", permissions: ["*"] };
  if (p === "/api/users") return fx("users");
  if (p === "/api/departments") return fx("departments");
  if (p === "/api/kpi/library") return fx("kpi-library");
  if (p === "/api/kpi/people") return fx("kpi-people");
  if (p === "/api/kpi/people/workers") return fx("kpi-people-workers");
  if (p === "/api/kpi/workers") return fx("kpi-workers");
  const w = /^\/api\/kpi\/workers\/([\w-]+)$/.exec(p);
  if (w && existsSync(join(fixDir, `kpi-worker-${w[1]}.json`))) return fx(`kpi-worker-${w[1]}`);
  if (p === "/api/kpi/users/u-chee") return fx("kpi-user-chee");
  if (p === "/api/kpi/me") {
    return { success: true, data: { period: "2026-11", locked: false, lines: [], rawScore: null, score: null, gateFailed: false, gateCap: 60, weightMeasured: 0, weightUnbuilt: 0 } };
  }
  if (p === "/api/worker/payslips") return { success: true, data: annPay };
  return { success: true, data: [] };
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
const owner = { id: "u-admin", email: "owner@example.com", displayName: "Owner", role: "SUPER_ADMIN", orgId: "hookka" };

async function session(viewport, worker = false) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  await ctx.addInitScript(({ u, isWorker }) => {
    try {
      sessionStorage.setItem("hookka_auth", JSON.stringify({ user: u }));
      if (isWorker) {
        localStorage.setItem("hookka.worker.token", "demo-token");
        localStorage.setItem("hookka.worker.me", JSON.stringify({ id: "W-ANN", empNo: "EMP-004", name: "ANN", departmentCode: "FAB_SEW" }));
      }
    } catch { /* ignore */ }
  }, { u: owner, isWorker: worker });
  // Only the backend's /api/*, never Vite's own /src/api/* modules.
  await ctx.route((u) => u.pathname.startsWith("/api/"), (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(answer(route.request().url())) }),
  );
  return ctx.newPage();
}
const shot = async (page, name) => {
  await page.waitForTimeout(700);
  await page.screenshot({ path: join(outDir, `${name}.png`) });
  console.log("saved", name);
};
const visible = (loc) => loc.filter({ visible: true }).first();

for (const [label, vp] of [["desktop", { width: 1366, height: 1000 }], ["phone", { width: 390, height: 1100 }]]) {
  const page = await session(vp);
  await page.goto(`${base}/kpi`, { waitUntil: "networkidle" });
  await page.locator("select").first().selectOption("2026-11");

  // 1. Library: pick Department efficiency, give it to ANN, scoped to Fabric Sewing.
  await visible(page.getByText("Department efficiency", { exact: true })).click();
  const ann = visible(page.locator("label", { hasText: "EMP-004" }));
  await ann.scrollIntoViewIfNeeded();
  await ann.click();
  await visible(page.getByRole("button", { name: "Fabric Sewing", exact: true })).click();
  await visible(page.getByText("Factory · Fabric Sewing", { exact: true })).scrollIntoViewIfNeeded();
  await shot(page, `${label}-1-library-who-carries-them`);

  // 2. People: factory employees by department.
  await page.getByRole("button", { name: "People", exact: true }).click();
  await visible(page.getByText("Factory employees", { exact: true })).scrollIntoViewIfNeeded();
  await shot(page, `${label}-2-people-factory`);

  // 3. ANN's card: Chee's card plus the attendance line.
  await page.getByRole("button", { name: "My KPI", exact: true }).click();
  await page.locator("select").nth(1).selectOption("worker:W-ANN");
  await visible(page.getByText(/After attendance/)).waitFor();
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot(page, `${label}-3-worker-card-ann`);

  // 4. Chee's card, unchanged (the owner's reference).
  await page.locator("select").nth(1).selectOption("u-chee");
  await visible(page.getByText("Earns this month")).waitFor();
  await shot(page, `${label}-4-office-card-chee-unchanged`);
  await page.context().close();

  // 5. ANN's phone: My Pay shows the KPI allowance next to her efficiency allowance.
  const wp = await session(vp, true);
  await wp.goto(`${base}/worker/pay`, { waitUntil: "networkidle" });
  await visible(wp.getByText("KPI allowance")).waitFor();
  await shot(wp, `${label}-5-worker-my-pay`);
  await wp.context().close();
}

// 6. ANN's November payslip: KPI allowance RM 300 × 24/26 = RM 276.92, and her
// efficiency allowance RM 150 × 24/26 = RM 138.46, both inside allowances.
const slip = {
  id: "PS-2611-004", employeeId: "W-ANN", employeeName: "ANN", employeeNo: "EMP-004", departmentCode: "FAB_SEW",
  period: "2026-11", basicSalary: 200000, workingDays: 26, absentDays: 2, absenceDeductionSen: 15385,
  otWeekdayHours: 0, otSundayHours: 0, otPHHours: 0, hourlyRate: 0, otWeekdayAmount: 0, otSundayAmount: 0, otPHAmount: 0,
  totalOT: 0, allowances: 27692 + 13846, kpiAllowanceSen: 27692, grossPay: 200000 - 15385 + 27692 + 13846,
  epfEmployee: 20400, epfEmployer: 24100, socsoEmployee: 925, socsoEmployer: 3225, eisEmployee: 370, eisEmployer: 370,
  pcb: 0, pcbStatus: "ZERO_PROVEN", totalDeductions: 20400 + 925 + 370,
  netPay: 200000 - 15385 + 27692 + 13846 - (20400 + 925 + 370), bankAccount: "", paymentMethod: "CASH", bankName: "",
  status: "APPROVED", absentDates: ["2026-11-12", "2026-11-13"], otDays: [], lateDays: [],
};
const html = resolve(outDir, "payslip-demo.tmp.html");
writeFileSync(html, generatePayslipHTML(slip));
for (const [label, vp] of [["desktop", { width: 1366, height: 900 }], ["phone", { width: 390, height: 844 }]]) {
  const p = await (await browser.newContext({ viewport: vp })).newPage();
  await p.goto(pathToFileURL(html).href);
  await p.waitForTimeout(400);
  await p.screenshot({ path: join(outDir, `${label}-6-payslip-ann.png`), fullPage: true });
  console.log("saved", `${label}-6-payslip-ann`);
}
await browser.close();
