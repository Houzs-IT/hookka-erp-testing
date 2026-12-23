// payslip-source.ts — where a printed payslip's figures come from (E-M7). Pure; desktop's rule (employees.tsx printPayslipForEmployee).

/** An estimate month has no stored payslip: its rows carry a synthetic id, and fetching that id would 404 (desktop's same guard). */
export const isProjectedId = (id: unknown): boolean => String(id ?? "").startsWith("projected-");

export type PayslipSource = { kind: "row" } | { kind: "fetch"; url: string };

/** Where the printed figures come from: the row in hand (estimate / no id) or the stored payslip. */
export function payslipSource(id: unknown): PayslipSource {
  return isProjectedId(id) || !id ? { kind: "row" } : { kind: "fetch", url: `/api/payslips/${encodeURIComponent(String(id))}` };
}

