// Owner 2026-12-23: 「sent了还是可以改duedate」. A due date typed by hand saves on
// a Sent card; automatic re-dating still leaves Sent cards alone.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("the job-card save never refuses a due date because the card was Sent", () => {
  const src = read("src/api/routes/production-orders/_helpers.ts");
  assert.match(src, /if \(body\.dueDate !== undefined\) updated\.dueDate = body\.dueDate;/);
  assert.doesNotMatch(src, /its due date is locked/);
  assert.doesNotMatch(read("src/api/lib/mcp-change-wrappers.ts"), /its due date is locked/);
});

test("the automatic writers still skip Sent cards", () => {
  for (const p of ["src/api/routes/sales-orders.ts", "src/api/routes/production-leadtimes.ts"]) {
    assert.match(read(p), /SENT-LOCK/, p);
  }
});
