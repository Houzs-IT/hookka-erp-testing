// Excel download of a bulk AI change (owner 2026-12-16, AI Connector PR E):
// every row before -> after as the approval card shows it, and once approved
// the result of each row. xlsx is loaded only when someone downloads.
import type * as XlsxNs from "xlsx";

export type BulkPair = { doc: string; field: string; before: string; after: string };
export type BulkRowOutcome = { row: number; record: string; ok: boolean; text: string };

/** The sheet as rows (header first) — pure, tested in tests/ai-connector-ui.test.mjs. */
export function bulkSheetRows(pairs: BulkPair[], results: BulkRowOutcome[] = []): (string | number)[][] {
  const byRecord = new Map(results.map((r) => [r.record, r]));
  const rows: (string | number)[][] = [["#", "Record", "Field", "Before", "After", ...(results.length ? ["Result"] : [])]];
  const order: string[] = [];
  for (const p of pairs) if (!order.includes(p.doc)) order.push(p.doc);
  for (const p of pairs) {
    const r = byRecord.get(p.doc);
    rows.push([order.indexOf(p.doc) + 1, p.doc, p.field, p.before, p.after, ...(results.length ? [r ? (r.ok ? "Done" : r.text) : ""] : [])]);
  }
  return rows;
}

export async function downloadBulkExcel(title: string, pairs: BulkPair[], results: BulkRowOutcome[] = []): Promise<void> {
  const XLSX: typeof XlsxNs = await import("xlsx");
  const ws = XLSX.utils.aoa_to_sheet(bulkSheetRows(pairs, results));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "AI bulk change");
  const safe = title.replace(/[^\w -]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "AI bulk change";
  XLSX.writeFile(wb, `${safe}.xlsx`);
}
