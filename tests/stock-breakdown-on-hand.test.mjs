// BUG-2026-12-24-903: a serial is created when its packing sticker is printed,
// so the Stock Breakdown counted beds that were never made.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("pieces on hand are finished pieces that have not left", () => {
  const src = readFileSync("src/api/routes/stock-breakdown.ts", "utf8").replace(/\s+/g, " ");
  const sql = src.slice(src.indexOf("u.status NOT IN ('DELIVERED', 'RETURNED')"), src.indexOf("ORDER BY u.mfdDate ASC"));
  assert.match(sql, /NOT EXISTS \( SELECT 1 FROM job_cards uj WHERE uj\.productionOrderId = u\.poId AND uj\.departmentCode = 'UPHOLSTERY' AND uj\.status NOT IN \('COMPLETED', 'TRANSFERRED'\)\)/);
  assert.match(sql, /d\.id IS NULL OR d\.status = 'DRAFT'/);
});
