-- Reports of a message or a person, for the management.
-- Applied at runtime by src/api/routes/content-reports.ts; this is the record.
CREATE TABLE IF NOT EXISTS content_reports (
  id            TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL,
  reporter_id   TEXT NOT NULL,
  reporter_name TEXT NOT NULL,
  reported_id   TEXT,
  reported_name TEXT NOT NULL,
  kind          TEXT NOT NULL,
  ref           TEXT NOT NULL,
  about         TEXT NOT NULL,
  reason        TEXT NOT NULL,
  note          TEXT NOT NULL DEFAULT '',
  excerpt       TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_content_reports_once
  ON content_reports (reporter_id, kind, ref, about);
