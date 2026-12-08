-- PO-1: authoritative, fail-closed abuse budgets (see worker/security.js).
-- One row per (policy, hashed client or "site", fixed window start). No raw IPs
-- or submitted content are stored. The scheduled job prunes expired rows.
-- Additive only: Worker versions that predate this table ignore it, so rollback
-- needs no down-migration.
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_expires_at ON rate_limits (expires_at);
