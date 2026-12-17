-- 0015-reports: M11 report runs and schedules (outline 4.2 and 4.5, KAI-117).
-- Numbered at merge in landing order. docs/modules/m11-reports.md sections 2, 4 and 5.
-- Tests: packages/reports/test/*.test.mjs, services/kairosd/test/reports.test.mjs.
-- IDs are lowercase UUIDv7 TEXT; times are INTEGER Unix milliseconds, UTC (M5 section 4.1).
--
-- reports: one row per run, any kind. M11 owns the phase vocabulary, so it is CHECKed here.
--   phase       running -> completed | failed | interrupted (Focus Queue's daily-report receipts).
--   viewed_at   NULL while unread; a completed run is unread until report.mark_read.
--   artifact_*  the Markdown artifact; data_sha256 the JSON artifact beside it.
--   provenance_json  every input the report rests on (queries, files with SHA-256, commit).
-- report_schedules: daily or weekly local-time schedules (section 5). next_run_at drives the
--   coordinator's single timer; a missed run is caught up once at startup. Deleting a schedule
--   first clears reports.schedule_id in the same transaction (every FK is RESTRICT, M5 4.1).

CREATE TABLE report_schedules (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('token_usage','performance','user','latency')),
  scope_type   TEXT NOT NULL CHECK (scope_type IN ('all','project','task')),
  scope_id     TEXT,
  params_json  TEXT NOT NULL CHECK (json_valid(params_json)),
  cadence      TEXT NOT NULL CHECK (cadence IN ('daily','weekly')),
  at_minute    INTEGER NOT NULL CHECK (at_minute BETWEEN 0 AND 1439),
  weekday      INTEGER CHECK (weekday IS NULL OR weekday BETWEEN 0 AND 6),
  enabled      INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  last_run_at  INTEGER,
  next_run_at  INTEGER NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  revision     INTEGER NOT NULL DEFAULT 0,
  CHECK ((scope_type = 'all') = (scope_id IS NULL)),
  CHECK ((cadence = 'weekly') = (weekday IS NOT NULL))
);
CREATE INDEX report_schedules_due ON report_schedules(next_run_at) WHERE enabled = 1;

CREATE TABLE reports (
  id               TEXT PRIMARY KEY,
  kind             TEXT NOT NULL CHECK (kind IN ('token_usage','performance','user','latency')),
  scope_type       TEXT NOT NULL CHECK (scope_type IN ('all','project','task')),
  scope_id         TEXT,
  period_from      INTEGER,
  period_to        INTEGER,
  params_json      TEXT NOT NULL CHECK (json_valid(params_json)),
  trigger          TEXT NOT NULL CHECK (trigger IN ('on_demand','scheduled')),
  schedule_id      TEXT REFERENCES report_schedules(id) ON DELETE RESTRICT,
  phase            TEXT NOT NULL CHECK (phase IN ('running','completed','failed','interrupted')),
  message          TEXT NOT NULL DEFAULT '' CHECK (length(message) <= 500),
  error            TEXT CHECK (error IS NULL OR length(error) <= 4000),
  started_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  finished_at      INTEGER,
  artifact_path    TEXT,
  artifact_sha256  TEXT CHECK (artifact_sha256 IS NULL OR length(artifact_sha256) = 64),
  artifact_bytes   INTEGER,
  data_sha256      TEXT CHECK (data_sha256 IS NULL OR length(data_sha256) = 64),
  provenance_json  TEXT CHECK (provenance_json IS NULL OR json_valid(provenance_json)),
  viewed_at        INTEGER,
  revision         INTEGER NOT NULL DEFAULT 0,
  CHECK ((scope_type = 'all') = (scope_id IS NULL)),
  CHECK (period_from IS NULL OR period_to IS NULL OR period_from <= period_to),
  CHECK ((phase = 'running') = (finished_at IS NULL)),
  CHECK (phase = 'completed' OR viewed_at IS NULL)
);
CREATE INDEX reports_recent ON reports(started_at DESC);
-- At most one running run per kind and scope (M11 section 4 rule 6).
CREATE UNIQUE INDEX reports_one_running ON reports(kind, scope_type, ifnull(scope_id, '')) WHERE phase = 'running';
