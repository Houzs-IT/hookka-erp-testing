// print-payslip.ts — "Print payslip" for one worker (E-M7, Phase 5). Same document and rules as desktop's printPayslipForEmployee
// (employees.tsx ~7508): a STORED payslip is re-read from GET /api/payslips/:id (the row + year-to-date), an estimate row (synthetic id
// "projected-…") prints the row in hand, and `generatePayslipHTML` stamps a draft month "ESTIMATE — NOT FINAL". Needs `payslips:read`
// (the same gate as the page). The print window is opened INSIDE the tap, before any await — a phone browser blocks one opened later —
// and filled once the data is back.
import type { PayslipDocData, PayslipYTD } from "@/lib/generate-payslip-pdf";
import { payslipSource } from "./payslip-source";
import { showInWindow } from "./run-print";


export async function printPayslip(row: { id?: string } & Record<string, unknown>): Promise<{ ok: boolean; message?: string }> {
  const win = window.open("", "_blank");
  if (!win) return { ok: false, message: "Allow pop-ups to print the payslip." };
  showInWindow(win, "Preparing payslip…");
  try {
    const src = payslipSource(row.id);
    let slip: unknown = row;
    let ytd: unknown;
    if (src.kind === "fetch") {
      const res = await fetch(src.url);
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as { data?: unknown; ytd?: unknown };
      if (!body.data) throw new Error("empty");
      slip = body.data;
      ytd = body.ytd;
    }
    // Loaded on demand (desktop does the same): the payslip layout is not part of the phone's first download.
    const { generatePayslipHTML } = await import("@/lib/generate-payslip-pdf");
    const html = generatePayslipHTML(slip as PayslipDocData, ytd as PayslipYTD | undefined);
    win.document.open();
    win.document.write(html);
    win.document.close();
    win.focus();
    // eslint-disable-next-line no-restricted-syntax -- non-React utility called from a tap handler (same as run-print.ts)
    setTimeout(() => win.print(), 500);
    return { ok: true };
  } catch {
    showInWindow(win, "Could not prepare the payslip. Close this tab and try again.");
    return { ok: false, message: "Could not prepare the payslip." };
  }
}
