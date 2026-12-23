-- AI Connector PR F (owner 2026-12-17): the weekly AI report.
-- src/api/lib/mcp-weekly-report.ts. Record of the schema: it also reaches each
-- environment through ensureWeeklyReportTable (a once-per-isolate guarded
-- self-apply of the same statement).
-- Down: none needed (additive only; reports are kept as history, never DROP).
CREATE TABLE IF NOT EXISTS mcp_weekly_reports (
  id          TEXT PRIMARY KEY,
  period_from TEXT NOT NULL,
  period_to   TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  stats_json  TEXT NOT NULL,
  text_admin  TEXT NOT NULL,
  text_staff  TEXT NOT NULL
);
