// A payslip and a printed report carry the employer's registered details from src/lib/constants.ts, never a placeholder.
import "./worker-words.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { COMPANY } = await import("../src/lib/constants.ts");
const { generatePayslipHTML } = await import("../src/lib/generate-payslip-pdf.ts");
const { buildReportHTML } = await import("../src/lib/print-report.ts");

const pages = {
  payslip: generatePayslipHTML({ period: "2026-07", employeeName: "Invented Worker" }),
  report: buildReportHTML({ title: "Invented report", filterSummary: "All", columns: [], rows: [] }),
};

for (const [name, html] of Object.entries(pages)) {
  test(`the ${name} prints the company registration number and address`, () => {
    assert.ok(html.includes(COMPANY.HOOKKA.regNo), "registration number");
    assert.ok(html.includes(COMPANY.HOOKKA.address), "address");
    assert.doesNotMatch(html, /XXXX|Lot XX/);
  });
}
