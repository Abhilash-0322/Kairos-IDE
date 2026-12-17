-- usage_events: M5 section 4.2 and 4.3, M10 section 5 (outline 1.8, KAI-041).
-- Unnumbered on purpose: M5 numbers migrations in landing order, so the integrator (KAI-021)
-- moves this file to migrations/kairos/<next>-usage-events.sql at merge.
-- IDs are lowercase UUIDv7 TEXT; times are INTEGER Unix milliseconds, UTC (M5 section 4.1).
-- run_id holds a runtime_id with no foreign key: telemetry may name a runtime before its row
-- commits, and resumed-away generations live only in events (M5 section 4.2, M8 section 3.5).
-- No column holds text from a prompt (M10 section 5 rule 3): only counts, IDs and labels.

CREATE TABLE usage_events (
  id                     TEXT NOT NULL,
  revision               INTEGER NOT NULL CHECK (revision >= 1),
  ts                     INTEGER NOT NULL,
  source                 TEXT NOT NULL,
  component              TEXT NOT NULL,
  provider               TEXT,
  model                  TEXT,
  task_id                TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
  run_id                 TEXT,
  scope                  TEXT,
  characters             INTEGER NOT NULL CHECK (characters >= 0),
  estimated_input_tokens INTEGER NOT NULL CHECK (estimated_input_tokens >= 0),
  estimate_method        TEXT NOT NULL CHECK (estimate_method = 'chars/4'),
  actual_input_tokens    INTEGER CHECK (actual_input_tokens IS NULL OR actual_input_tokens >= 0),
  actual_output_tokens   INTEGER CHECK (actual_output_tokens IS NULL OR actual_output_tokens >= 0),
  actual_total_tokens    INTEGER CHECK (actual_total_tokens IS NULL OR actual_total_tokens >= 0),
  cached_input_tokens    INTEGER CHECK (cached_input_tokens IS NULL OR cached_input_tokens >= 0),
  component_detail_json  TEXT CHECK (component_detail_json IS NULL OR json_valid(component_detail_json)),
  PRIMARY KEY (id, revision)
);
CREATE INDEX usage_events_task_ts ON usage_events(task_id, ts);

-- M5 section 4.3: append-only (M10 rule 1); a correction appends a higher revision.
CREATE TRIGGER usage_events_append_only_update
BEFORE UPDATE ON usage_events
BEGIN SELECT RAISE(ABORT, 'usage_events are append-only'); END;

CREATE TRIGGER usage_events_append_only_delete
BEFORE DELETE ON usage_events
BEGIN SELECT RAISE(ABORT, 'usage_events are append-only'); END;
