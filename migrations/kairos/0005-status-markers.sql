-- Status-marker streams: master plan M5 rows status_feedback, status_samples and
-- status_expiry_estimates, owned by M10 (AP-D5-6, approved 2026-11-15; outline 1.8, KAI-041).
-- Shapes follow KAI-028's evidence/status-marker-experiments.md sections 3.1, 3.3 and 4 S2.
-- Unnumbered on purpose: the integrator (KAI-021) numbers it in landing order. It does not depend
-- on usage-events.sql, so the two may take either order.
-- IDs are lowercase UUIDv7 TEXT; times are INTEGER Unix milliseconds, UTC (M5 section 4.1).
-- Privacy (section 3.3): no column holds terminal output, prompt or transcript text. `note`
-- holds only what the user typed into the marker popover, at most 280 characters.

-- The user's "Status wrong?" and "Status is right" labels.
CREATE TABLE status_feedback (
  id                 TEXT PRIMARY KEY,
  ts                 INTEGER NOT NULL,
  agent_id           TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
  task_id            TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  session_id         TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  runtime_epoch      INTEGER NOT NULL CHECK (runtime_epoch >= 1),
  provider           TEXT NOT NULL,
  provider_version   TEXT,
  surface            TEXT NOT NULL CHECK (surface IN ('header', 'sidebar', 'cli')),
  verdict            TEXT NOT NULL CHECK (verdict IN ('wrong', 'right')),
  correct            TEXT,
  shown_arm          TEXT NOT NULL,
  shown_view_json    TEXT NOT NULL CHECK (json_valid(shown_view_json)),
  arms_json          TEXT NOT NULL CHECK (json_valid(arms_json)),
  observation_cursor TEXT,
  note               TEXT CHECK (note IS NULL OR length(note) <= 280),
  -- A "right" mark confirms what was shown; a "wrong" mark names the correct state or not_sure.
  CHECK ((verdict = 'right') = (correct IS NULL))
);
CREATE INDEX status_feedback_agent_ts ON status_feedback(agent_id, ts);

CREATE TRIGGER status_feedback_append_only_update
BEFORE UPDATE ON status_feedback
BEGIN SELECT RAISE(ABORT, 'status_feedback is append-only'); END;

CREATE TRIGGER status_feedback_append_only_delete
BEFORE DELETE ON status_feedback
BEGIN SELECT RAISE(ABORT, 'status_feedback is append-only'); END;

-- One row whenever any arm's (state, source, activity, stale, corroboration) tuple changes,
-- carrying every arm's tuple (section 3.1 "Recording").
CREATE TABLE status_samples (
  id            TEXT PRIMARY KEY,
  ts            INTEGER NOT NULL,
  agent_id      TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
  session_id    TEXT REFERENCES sessions(id) ON DELETE RESTRICT,
  runtime_epoch INTEGER CHECK (runtime_epoch IS NULL OR runtime_epoch >= 1),
  arms_json     TEXT NOT NULL CHECK (json_valid(arms_json))
);
CREATE INDEX status_samples_agent_ts ON status_samples(agent_id, ts);

CREATE TRIGGER status_samples_append_only_update
BEFORE UPDATE ON status_samples
BEGIN SELECT RAISE(ABORT, 'status_samples are append-only'); END;

CREATE TRIGGER status_samples_append_only_delete
BEFORE DELETE ON status_samples
BEGIN SELECT RAISE(ABORT, 'status_samples are append-only'); END;

-- S2's daily input: the p95 gap between one provider's consecutive observations of one source,
-- over the window. Each run appends; readers take the newest row per (provider, source).
CREATE TABLE status_expiry_estimates (
  provider     TEXT NOT NULL,
  source       TEXT NOT NULL,
  p95_s        REAL NOT NULL CHECK (p95_s >= 0),
  sample_count INTEGER NOT NULL CHECK (sample_count >= 1),
  computed_at  INTEGER NOT NULL,
  window_from  INTEGER NOT NULL,
  PRIMARY KEY (provider, source, computed_at)
);

CREATE TRIGGER status_expiry_estimates_append_only_update
BEFORE UPDATE ON status_expiry_estimates
BEGIN SELECT RAISE(ABORT, 'status_expiry_estimates are append-only'); END;
