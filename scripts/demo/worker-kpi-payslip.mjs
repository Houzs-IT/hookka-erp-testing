// ---------------------------------------------------------------------------
// worker-kpi-payslip.mjs — demo payslip with a "KPI allowance" line, rendered
// by the real generatePayslipHTML (the office print and the worker phone both
// use it). Made-up worker, no database.
//
//   node --import tsx/esm scripts/demo/worker-kpi-payslip.mjs <out.html>
// ---------------------------------------------------------------------------
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { generatePayslipHTML } = await import(
  pathToFileURL(resolve(process.cwd(), "src/lib/generate-payslip-pdf.ts")).href
);

// A November 2026 slip: RM 2,000 basic, RM 100 efficiency allowance, and the
// settled KPI payout of RM 120 (score 64.5 → the 60+ band, 40% of RM 300).
// EPF is on the basic only: the allowances do not move it.
const slip = {
  id: "PS-2611-001", employeeId: "W1", employeeName: "Ahmad Faiz", employeeNo: "E001",
  departmentCode: "UPHOLSTERY", period: "2026-11",
  basicSalary: 200000, workingDays: 26, absentDays: 0, absenceDeductionSen: 0,
  otWeekdayHours: 4, otSundayHours: 0, otPHHours: 0, hourlyRate: 855,
  otWeekdayAmount: 5130, otSundayAmount: 0, otPHAmount: 0, totalOT: 5130,
  allowances: 22000, kpiAllowanceSen: 12000,
  grossPay: 200000 + 5130 + 22000,
  epfEmployee: 22000, epfEmployer: 26000, socsoEmployee: 995, socsoEmployer: 3475,
  eisEmployee: 395, eisEmployer: 395, pcb: 0, pcbStatus: "ZERO_PROVEN",
  totalDeductions: 22000 + 995 + 395,
  netPay: 200000 + 5130 + 22000 - (22000 + 995 + 395),
  bankAccount: "", paymentMethod: "CASH", bankName: "", status: "APPROVED",
  absentDates: [], otDays: [{ date: "2026-11-12", hours: 4 }], lateDays: [],
};
const out = resolve(process.argv[2] ?? "payslip-demo.html");
writeFileSync(out, generatePayslipHTML(slip));
console.log("wrote", out);
