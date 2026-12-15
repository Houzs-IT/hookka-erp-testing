// Owner 2026-12-15: finished orders leave the workers' order notice; when all
// are finished the notice is hidden. Worker announcements show their date even
// when folded.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
try { register("tsx/esm", pathToFileURL("./")); } catch { /* native strip */ }

const lib = await import(
  pathToFileURL(resolve(process.cwd(), "src/lib/order-notification.ts")).href
);
const orders = [
  { poNo: "SO-2611-029-01", model: "HILTON(A) BEDFRAME", requiredDate: "2026-11-04", status: "PENDING" },
  { poNo: "SO-2611-039-01", model: "DIVAN ONLY", requiredDate: "2026-10-31", status: "PENDING" },
  { poNo: "SV-2611-001-01", model: "JAGER BEDFRAME", requiredDate: "2026-10-31", status: "PENDING" },
];

test("pruneOrderNotice drops the finished order block and fixes the count", () => {
  const n = lib.buildOrderNotice({ priority: "OVERDUE", orders });
  assert.equal(n.title, "OVERDUE ORDERS - 3 orders");
  const p = lib.pruneOrderNotice(n, ["SO-2611-039-01"], 3);
  assert.equal(p.title, "OVERDUE ORDERS - 2 orders");
  assert.ok(!p.body.includes("SO-2611-039-01"));
  assert.ok(!p.body.includes("DIVAN ONLY"));
  assert.ok(p.body.includes("SO-2611-029-01"));
  assert.ok(p.body.includes("SV-2611-001-01"));
  assert.ok(p.body.includes("Priority: OVERDUE"));
});

test("pruneOrderNotice keeps the Priority line when the LAST order is done", () => {
  const n = lib.buildOrderNotice({ priority: "URGENT", orders });
  const p = lib.pruneOrderNotice(n, ["SV-2611-001-01"], 3);
  assert.ok(!p.body.includes("SV-2611-001-01"));
  assert.ok(!p.body.includes("JAGER"));
  assert.ok(p.body.includes("Priority: URGENT"));
  assert.equal(p.title, "URGENT ORDERS - 2 orders");
});

test("pruneOrderNotice works on a translated body (same 4-line blocks)", () => {
  const zh = {
    title: "逾期订单 - 3 张订单",
    body: "订单号：SO-2611-029-01\n型号：A\n要求日期：04/11/2026\n当前状态：待处理\n\n订单号：SO-2611-039-01\n型号：B\n要求日期：31/10/2026\n当前状态：待处理\n优先级：OVERDUE",
  };
  const p = lib.pruneOrderNotice(zh, ["SO-2611-029-01"], 2);
  assert.ok(!p.body.includes("SO-2611-029-01"));
  assert.ok(p.body.startsWith("订单号：SO-2611-039-01"));
});

test("nothing done → unchanged", () => {
  const n = lib.buildOrderNotice({ priority: "OVERDUE", orders });
  assert.deepEqual(lib.pruneOrderNotice(n, [], 3), n);
});

test("worker GET prunes order notices; done = COMPLETED/CANCELLED; office list untouched", () => {
  const src = readFileSync("src/api/routes/announcements.ts", "utf8");
  assert.match(src, /const ORDER_DONE = new Set\(\["COMPLETED", "CANCELLED"\]\)/);
  assert.match(src, /data: await pruneFinishedOrderNotices\(c\.var\.DB, active\.map\(toPublic\), myDeptCodes\)/);
  assert.match(src, /const CARD_DONE = new Set\(\["COMPLETED", "TRANSFERRED", "CANCELLED"\]\)/);
  assert.match(src, /await withCoveringFabCut\(db, id, probe\)/);
  assert.match(src, /import \{ withCoveringFabCut \} from "\.\/production-orders\/_helpers";/);
  assert.match(src, /done: poDone \|\| \(!!m && m\.any && !m\.open\)/);
  assert.match(src, /if \(doneNos\.length >= ids\.length\) continue;/);
  assert.equal((src.match(/pruneFinishedOrderNotices\(/g) || []).length, 2); // def + worker GET only
});

test("worker home shows the announcement date in the always-visible badge row", () => {
  const src = readFileSync("src/pages/worker/index.tsx", "utf8");
  assert.match(src, /order-last ml-auto text-\[11px\] text-\[#8A8680\]">\s*\{fmtDay\(a\.createdAt\)\}/);
});
