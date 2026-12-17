-- completions-attention: M5 section 4.2 (outline 1.9), M8 section 9 (completion contract) and
-- M20 section 3 (attention records), KAI-042. Unnumbered: KAI-021 numbers it at merge, in landing
-- order. One file holds both tables because attention.completion_id references completions, so
-- the two must land in this order under any numbering.
-- IDs are lowercase UUIDv7 TEXT; times are INTEGER Unix milliseconds, UTC (M5 section 4.1).
-- No CHECK on attention.kind, source, or resolution: M5 section 4.2 leaves those vocabularies to
-- M8 and M20 until their owners freeze them; packages/domain/src/attention validates them.

CREATE TABLE completions (
  id                        TEXT PRIMARY KEY,
  agent_id                  TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
  session_id                TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  runtime_id                TEXT NOT NULL,
  claimed_outcome           TEXT NOT NULL,
  validation_artifacts_json TEXT NOT NULL CHECK (json_valid(validation_artifacts_json)),
  remaining_risks_json      TEXT NOT NULL CHECK (json_valid(remaining_risks_json)),
  head_oid                  TEXT,
  observed_json             TEXT NOT NULL CHECK (json_valid(observed_json)),
  verified                  INTEGER NOT NULL CHECK (verified IN (0,1)),
  failed_rules_json         TEXT CHECK (failed_rules_json IS NULL OR json_valid(failed_rules_json)),
  review_state              TEXT NOT NULL,
  created_at                INTEGER NOT NULL,
  updated_at                INTEGER NOT NULL,
  revision                  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX completions_agent ON completions(agent_id);

-- A projection of attention.* events (M20 section 2): replaying them rebuilds it (M20-C8).
-- status_event_seq references events immediately, so the event it names is appended first.
CREATE TABLE attention (
  id               TEXT PRIMARY KEY,
  scope            TEXT NOT NULL,
  agent_id         TEXT REFERENCES agents(id) ON DELETE RESTRICT,
  task_id          TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
  session_id       TEXT REFERENCES sessions(id) ON DELETE RESTRICT,
  runtime_id       TEXT,
  kind             TEXT NOT NULL,
  reason           TEXT,
  host_session_id  TEXT,
  dedupe_key       TEXT NOT NULL,
  raise_count      INTEGER NOT NULL DEFAULT 1,
  summary          TEXT NOT NULL CHECK (length(summary) <= 200),
  source           TEXT NOT NULL,
  channel          TEXT NOT NULL,
  raised_at        INTEGER NOT NULL,
  observed_at      INTEGER,
  status_event_seq INTEGER NOT NULL REFERENCES events(seq) ON DELETE RESTRICT,
  completion_id    TEXT REFERENCES completions(id) ON DELETE RESTRICT,
  acknowledged_at  INTEGER,
  resolved_at      INTEGER,
  resolution       TEXT,
  updated_at       INTEGER NOT NULL,
  -- NEW-M20-1: only an unmanaged record names a host session, and it never names a sessions row.
  CHECK ((reason IS 'unmanaged') = (host_session_id IS NOT NULL)),
  CHECK (scope = 'agent' OR session_id IS NULL)
);
-- M20 section 3.4 rule 1: one open record per condition. dedupe_key is never null, so SQLite's
-- distinct-NULLs rule cannot let a duplicate through.
CREATE UNIQUE INDEX attention_one_open ON attention(dedupe_key) WHERE resolved_at IS NULL;
