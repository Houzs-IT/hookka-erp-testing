// The API returns camelCase keys (estValueSen); the Sales Pipeline and its CRM panel are typed on the column names.
// Without the conversion every value reads as blank: RM 0.00 totals, and Save on a lead writes the blanks back.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { snakeKeys } from "../src/lib/snake-keys.ts";

const read = (p) => readFileSync(resolve(process.cwd(), p), "utf8");

test("a row as the API returns it is readable by column name", () => {
  const row = snakeKeys({ id: "l1", estValueSen: 1000000, nextFollowUp: "2030-01-05", lostReason: null, customerName: "A" });
  assert.equal(row.est_value_sen, 1000000);
  assert.equal(row.next_follow_up, "2030-01-05");
  assert.equal(row.lost_reason, null);
  assert.equal(row.customer_name, "A");
  assert.equal(row.id, "l1");
});

test("a row that already carries the column name keeps it", () => {
  assert.equal(snakeKeys({ est_value_sen: 5 }).est_value_sen, 5);
});

test("every row the pipeline and the CRM panel fetch goes through it", () => {
  const page = read("src/pages/leads/index.tsx");
  // board, list view, follow-ups, lead catalogue
  assert.equal((page.match(/\.map\(snakeKeys\)/g) ?? []).length, 4);
  assert.match(read("src/components/customer/CrmPanel.tsx"), /j\.data\.map\(snakeKeys\)/);
});

// formatCurrency takes sen. Dividing first printed a RM 10,000 lead as RM 100.00 once the value arrived at all.
test("a lead card formats its value from sen, once", () => {
  assert.match(read("src/pages/leads/index.tsx"), /formatCurrency\(l\.est_value_sen\)/);
});
