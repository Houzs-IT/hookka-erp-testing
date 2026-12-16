-- AI Connector PR C (owner 2026-12-17): "Away? Let someone approve for you".
-- src/api/lib/mcp-delegation.ts. Record of the schema: it also reaches each
-- environment through ensureDelegationTables (a once-per-isolate guarded
-- self-apply of the same statements).
-- Down: none needed (additive only; never DROP — a stopped delegation and
-- every decision made for someone are kept as history).
CREATE TABLE IF NOT EXISTS mcp_approval_delegations (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL,
  delegate_id TEXT NOT NULL,
  note        TEXT,
  starts_at   TEXT NOT NULL,
  ends_at     TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  stopped_at  TEXT,
  stopped_by  TEXT
);
CREATE INDEX IF NOT EXISTS mcp_approval_delegations_owner_idx ON mcp_approval_delegations (owner_id, stopped_at);
CREATE INDEX IF NOT EXISTS mcp_approval_delegations_delegate_idx ON mcp_approval_delegations (delegate_id, stopped_at);
CREATE TABLE IF NOT EXISTS mcp_delegated_decisions (
  id            TEXT PRIMARY KEY,
  delegation_id TEXT NOT NULL,
  action_id     TEXT NOT NULL,
  owner_id      TEXT NOT NULL,
  delegate_id   TEXT NOT NULL,
  decision      TEXT NOT NULL,
  ok            INTEGER NOT NULL,
  status        INTEGER,
  title         TEXT,
  note          TEXT,
  at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS mcp_delegated_decisions_owner_idx ON mcp_delegated_decisions (owner_id, at);
