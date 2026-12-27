// Punch, scan and report reads make sure their tables are there before using
// them. On a database that already has them, not one CREATE or ALTER is sent: an
// index or table statement is otherwise sent on every new server instance, and
// the report tables were on every request.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureNonprodRequests } from "../src/api/routes/worker.ts";
import { ensureAttendanceGeo } from "../src/api/lib/attendance-read.ts";
import { ensureDeptScanEvents } from "../src/api/lib/punch-autofill.ts";
import { ensureClosedMonthTable } from "../src/api/lib/closed-month.ts";
import { ensureFeedSnapshotTable } from "../src/api/lib/dashboard-snapshot.ts";
import { ensureDashboardSnapshotTable, ensureOverviewSnapshotTable, ensureReportSnapshotTable } from "../src/api/routes/accounting.ts";
import { ensureBriefSnapshotTable, ensureComplianceSnapshotTable } from "../src/api/routes/reports.ts";
import { ensureFgStockSnapshotTable } from "../src/api/routes/inventory.ts";

const ENSURES = {
  ensureAttendanceGeo, ensureNonprodRequests, ensureDeptScanEvents, ensureClosedMonthTable, ensureFeedSnapshotTable,
  ensureReportSnapshotTable, ensureOverviewSnapshotTable, ensureDashboardSnapshotTable,
  ensureComplianceSnapshotTable, ensureBriefSnapshotTable, ensureFgStockSnapshotTable,
};

const COLUMNS = ["id", "clockinlat", "clockinlng", "clockoutlat", "clockoutlng", "clockinphoto", "clockoutphoto", "clock_in_no_location", "clock_out_no_location", "after_punch_open", "category", "kind", "job_card_id", "reject_reason", "approved_hours", "taken_from"];
const INDEXES = ["idx_worker_nonprod_requests_worker", "idx_worker_nonprod_requests_status", "idx_dept_scan_events_worker_date"];

/** A database that has everything, or one whose catalog is empty and refuses DDL. */
function makeDb(complete) {
  const sent = [];
  let catalogReads = 0;
  const prepare = (sql) => {
    let args = [];
    const stmt = {
      bind: (...a) => ((args = a), stmt),
      async all() {
        catalogReads++;
        if (!complete) return { results: [] };
        if (/information_schema/.test(sql)) return { results: args.flatMap((t) => COLUMNS.map((c) => ({ t, c, d: "text" }))) };
        return { results: INDEXES.map((i) => ({ i })) };
      },
      async run() {
        sent.push(sql);
        if (!complete) throw new Error("connection lost");
        return {};
      },
    };
    return stmt;
  };
  return { db: { prepare }, sent, reads: () => catalogReads };
}

for (const [name, ensure] of Object.entries(ENSURES)) {
  test(name, async () => {
    // Empty database first: the statements are sent, and a failed round is not remembered.
    const empty = makeDb(false);
    await assert.rejects(ensure(empty.db), /connection lost/);
    assert.ok(empty.sent.length > 0 && empty.sent.every((s) => /^\s*(CREATE|ALTER)/.test(s)), "statements sent");
    const there = makeDb(true);
    await ensure(there.db);
    assert.deepEqual(there.sent, [], "a statement was sent for something that exists");
    const reads = there.reads();
    await ensure(there.db);
    assert.equal(there.reads(), reads, "the second call looked again");
  });
}
