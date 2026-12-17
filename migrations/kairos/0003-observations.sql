-- 0003-observations: M5 section 4.2 (outline 1.6, KAI023-AP2), M8 section 8 (KAI-036). Numbered in
-- landing order, after 0002-context-files. Test: packages/storage/test/observations-migration.test.mjs.
-- IDs are lowercase UUIDv7 TEXT; times are INTEGER Unix milliseconds, UTC (M5 section 4.1).
-- No CHECK on `source`: KAI-026 amendment A1 (approved as conditional) may add a fifth source
-- through the manifest "without a schema change" (M8 section 8.1).

CREATE TABLE observations (
  id           TEXT PRIMARY KEY,
  agent_id     TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
  source       TEXT NOT NULL,
  observed_at  INTEGER NOT NULL,
  expires_at   INTEGER,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json))
);
CREATE INDEX observations_effective ON observations(agent_id, source, observed_at);

-- M8 section 3.1: an observation's fields are immutable; corrections append.
CREATE TRIGGER observations_immutable
BEFORE UPDATE ON observations
BEGIN SELECT RAISE(ABORT, 'observations are append-only'); END;
