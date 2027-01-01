// What becomes of each timed job while the system is under maintenance (docs/MAINTENANCE-SWITCH.md).
// tests/system-upgrade-jobs.test.mjs fails when a timed job is missing here.

/**
 * repeats  the next run does what this one would have done: answered "paused", nothing kept
 * kept     written down and run after the opening, in the order they were due
 * late     worth nothing afterwards: left out
 * byHand   a person starts it and sees the refusal
 */
export type JobRule = "repeats" | "kept" | "late" | "byHand";

export const TIMED_JOBS: Readonly<Record<string, JobRule>> = {
  "/api/internal/process-email-outbox": "repeats", // every 5 minutes; waiting mails stay in the list
  "/api/internal/health-hub-report": "repeats",
  "/api/internal/warm-lists": "repeats",
  "/api/internal/scan-queue-sweep": "repeats",
  "/api/internal/replay-audit-dlq": "repeats",
  "/api/internal/reports/due-trigger": "repeats", // sends what came due today and has not gone out
  "/api/internal/agents/heartbeat": "repeats",
  "/api/internal/agents/run-generate": "repeats", // started by the heartbeat
  "/api/internal/mcp-proactive/tick": "repeats", // started by the heartbeat, once per person per day
  "/api/internal/mcp-alerts/run": "repeats", // started by the heartbeat, once a day
  "/api/internal/hrms/attendance-push": "repeats", // each run sends today and the two days before again
  "/api/internal/delivery-agent/run-trigger": "repeats", // the heartbeat runs it when the 07:30 one was missed
  "/api/internal/meetings-directory": "repeats",

  "/api/internal/auto-clockout": "kept",
  "/api/internal/floor-live-snapshot": "kept",
  "/api/internal/payroll-draft-refresh": "kept",
  "/api/qc-pending/trigger": "kept", // with the time slot it was for
  "/api/internal/nightly-pi-gl-backfill": "kept",
  "/api/internal/nightly-counter-rebuild": "kept",
  "/api/internal/rebuild-dashboard-snapshot": "kept",
  "/api/internal/board-report-prebuild": "kept",
  "/api/internal/warm-daily": "kept",
  "/api/internal/distill-ocr-rules": "kept",
  "/api/internal/mcp-weekly-report": "kept",
  "/api/internal/backup-prune": "kept", // it also writes down that the backup went well

  "/api/push/clock-reminder": "late", // nobody can clock in or out while the system is closed

  "/api/internal/complete-partial-scans": "byHand",
  "/api/internal/reports/efficiency-trigger": "byHand",
  "/api/internal/reports/schedule-trigger": "byHand",
  "/api/internal/reports/overdue-trigger": "byHand",
  "/api/internal/reports/brief-trigger": "byHand",
};

/** The tick that puts back what was kept: every 5 minutes, from the timer worker and, late, from GitHub. */
export const CATCH_UP_TICK = "/api/internal/process-email-outbox";
