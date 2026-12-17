-- 0024-sync-core: KAI-193 lane L1, M21 (multi-host sync) sections 4 and 5. Additive only: every
-- existing table keeps its rows, and nothing here dials a peer. Capture itself is not schema: the
-- writer installs TEMP triggers from the sync registry (services/kairosd/src/sync/registry.ts) on
-- its own connection after this migration (packages/storage/src/sync-capture.ts).
--
-- sync_host          one row: this install's host_id (UUIDv7) and label. Written by the writer on
--                    first open after this migration, never synced.
-- sync_changes       the change log. Local changes get origin_host_id = this host and the next
--                    origin_seq; changes from peers keep their origin's. (origin_host_id,
--                    origin_seq) is unique, which makes apply idempotent. Rows are pruned once
--                    every member applied them and they are 30 days old (sync_log_floor keeps
--                    the pruned high-water mark per origin).
-- sync_field_clocks  per (table, row, field): the HLC of the value this host holds.
-- sync_rows          per row: creation HLC (task key collisions, 5.3) and the delete tombstone.
-- sync_vectors       per peer (and this host, peer_host_id = own host_id) and origin: the highest
--                    origin_seq that host has applied.
-- sync_pending       changes that could not apply yet (newer schema, unknown field, missing
--                    parent, unique clash), retried after every batch and after a migration.
-- sync_peers         what this host last heard from each peer in sync.hello.
-- sync_subscriptions the projects whose data this host keeps (9). Every existing project is
--                    subscribed, so an upgraded Mac keeps all it has.
-- peer_*             read-only mirrors of other hosts' owned rows (section 4). No foreign keys:
--                    a mirror never constrains local data, and local recovery never reads them.
-- repositories.origin_url  the normalized origin, backfilled from Git by kairosd after startup.
-- tasks.renamed_from / canonical_key / key_epoch  task key collisions (5.3). key stays the local
--                    UNIQUE key; canonical_key is set while key is a provisional "KEY~host".
--                    tasks_identity_immutable now admits a key change only with key_epoch + 1.

CREATE TABLE sync_host (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  host_id    TEXT NOT NULL,
  label      TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE sync_changes (
  seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  origin_host_id TEXT NOT NULL,
  origin_seq     INTEGER NOT NULL CHECK (origin_seq >= 1),
  hlc            TEXT NOT NULL,
  table_name     TEXT NOT NULL,
  row_id         TEXT NOT NULL,
  op             TEXT NOT NULL CHECK (op IN ('upsert', 'delete')),
  fields_json    TEXT NOT NULL CHECK (json_valid(fields_json)),
  project_id     TEXT,
  schema_version INTEGER NOT NULL,
  received_at    INTEGER NOT NULL,
  UNIQUE (origin_host_id, origin_seq)
);
CREATE INDEX sync_changes_row ON sync_changes (table_name, row_id);
CREATE INDEX sync_changes_project ON sync_changes (project_id) WHERE project_id IS NOT NULL;

CREATE TABLE sync_log_floor (
  origin_host_id TEXT PRIMARY KEY,
  origin_seq     INTEGER NOT NULL
);

CREATE TABLE sync_field_clocks (
  table_name TEXT NOT NULL,
  row_id     TEXT NOT NULL,
  field      TEXT NOT NULL,
  hlc        TEXT NOT NULL,
  PRIMARY KEY (table_name, row_id, field)
);

CREATE TABLE sync_rows (
  table_name     TEXT NOT NULL,
  row_id         TEXT NOT NULL,
  origin_host_id TEXT NOT NULL,
  created_hlc    TEXT NOT NULL,
  deleted_hlc    TEXT,
  project_id     TEXT,
  PRIMARY KEY (table_name, row_id)
);

CREATE TABLE sync_vectors (
  peer_host_id   TEXT NOT NULL,
  origin_host_id TEXT NOT NULL,
  origin_seq     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (peer_host_id, origin_host_id)
);

CREATE TABLE sync_pending (
  origin_host_id TEXT NOT NULL,
  origin_seq     INTEGER NOT NULL,
  reason         TEXT NOT NULL,
  detail         TEXT,
  attempts       INTEGER NOT NULL DEFAULT 0,
  parked_at      INTEGER NOT NULL,
  PRIMARY KEY (origin_host_id, origin_seq)
);

CREATE TABLE sync_peers (
  host_id          TEXT PRIMARY KEY,
  label            TEXT NOT NULL,
  schema_version   INTEGER,
  protocol_version TEXT,
  app_version      TEXT,
  subscriptions_json TEXT CHECK (subscriptions_json IS NULL OR json_valid(subscriptions_json)),
  conflicts_json   TEXT CHECK (conflicts_json IS NULL OR json_valid(conflicts_json)),
  clock_skew_ms    INTEGER,
  hello_at         INTEGER,
  last_sync_at     INTEGER,
  behind_by        INTEGER,
  snapshot_done    INTEGER NOT NULL DEFAULT 0 CHECK (snapshot_done IN (0, 1))
);

CREATE TABLE sync_subscriptions (
  project_id      TEXT PRIMARY KEY,
  subscribed_at   INTEGER NOT NULL,
  needs_snapshot  INTEGER NOT NULL DEFAULT 0 CHECK (needs_snapshot IN (0, 1))
);
INSERT INTO sync_subscriptions (project_id, subscribed_at)
SELECT id, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) FROM projects;

ALTER TABLE repositories ADD COLUMN origin_url TEXT;
CREATE INDEX repositories_origin_url ON repositories (origin_url) WHERE origin_url IS NOT NULL;

ALTER TABLE tasks ADD COLUMN renamed_from TEXT;
ALTER TABLE tasks ADD COLUMN canonical_key TEXT;
ALTER TABLE tasks ADD COLUMN key_epoch INTEGER NOT NULL DEFAULT 0;
DROP TRIGGER tasks_identity_immutable;
CREATE TRIGGER tasks_identity_immutable
BEFORE UPDATE OF project_id, key ON tasks
WHEN NEW.project_id IS NOT OLD.project_id OR (NEW.key IS NOT OLD.key AND NEW.key_epoch IS NOT OLD.key_epoch + 1)
BEGIN SELECT RAISE(ABORT, 'task identity is immutable'); END;

-- Mirrors of owned rows (section 4). Columns are the synced fields of each owned table plus host_id.
CREATE TABLE peer_repositories (
  host_id TEXT NOT NULL, id TEXT NOT NULL,
  primary_path TEXT, integration_ref TEXT, origin_url TEXT, created_at INTEGER,
  PRIMARY KEY (host_id, id)
);
CREATE TABLE peer_project_repositories (
  host_id TEXT NOT NULL, id TEXT NOT NULL, project_id TEXT, repository_id TEXT,
  PRIMARY KEY (host_id, id)
);
CREATE TABLE peer_agents (
  host_id TEXT NOT NULL, id TEXT NOT NULL,
  task_id TEXT, provider TEXT, title TEXT, description TEXT, stage TEXT, cli TEXT, model TEXT, effort TEXT,
  activity TEXT, activity_at INTEGER, resolution TEXT, resolved_at TEXT, created_at INTEGER, updated_at INTEGER,
  PRIMARY KEY (host_id, id)
);
CREATE INDEX peer_agents_task ON peer_agents (task_id);
CREATE TABLE peer_sessions (
  host_id TEXT NOT NULL, id TEXT NOT NULL,
  task_id TEXT, agent_id TEXT, workspace_id TEXT, runtime_id TEXT, epoch INTEGER, state TEXT, terminating INTEGER,
  ended TEXT, created_at INTEGER, updated_at INTEGER,
  PRIMARY KEY (host_id, id)
);
CREATE INDEX peer_sessions_task ON peer_sessions (task_id);
CREATE TABLE peer_workspaces (
  host_id TEXT NOT NULL, id TEXT NOT NULL,
  repository_id TEXT, task_id TEXT, kind TEXT, branch TEXT, base_oid TEXT, state TEXT, immutable_path TEXT,
  created_at INTEGER, updated_at INTEGER,
  PRIMARY KEY (host_id, id)
);
CREATE TABLE peer_attention (
  host_id TEXT NOT NULL, id TEXT NOT NULL,
  scope TEXT, agent_id TEXT, task_id TEXT, session_id TEXT, kind TEXT, reason TEXT, summary TEXT, source TEXT,
  channel TEXT, raised_at INTEGER, acknowledged_at INTEGER, resolved_at INTEGER, resolution TEXT, updated_at INTEGER,
  PRIMARY KEY (host_id, id)
);
CREATE INDEX peer_attention_task ON peer_attention (task_id);
CREATE TABLE peer_completions (
  host_id TEXT NOT NULL, id TEXT NOT NULL,
  agent_id TEXT, session_id TEXT, claimed_outcome TEXT, verified INTEGER, review_state TEXT, head_oid TEXT,
  created_at INTEGER, updated_at INTEGER,
  PRIMARY KEY (host_id, id)
);
CREATE TABLE peer_schedules (
  host_id TEXT NOT NULL, id TEXT NOT NULL,
  action TEXT, task_id TEXT, title TEXT, provider TEXT, fire_at INTEGER, repeat_every_ms INTEGER, expires_at INTEGER,
  agent_id TEXT, state TEXT, last_fired_at INTEGER, finished_at INTEGER, outcome_detail TEXT, created_at INTEGER, updated_at INTEGER,
  PRIMARY KEY (host_id, id)
);
CREATE TABLE peer_reports (
  host_id TEXT NOT NULL, id TEXT NOT NULL,
  kind TEXT, scope_type TEXT, scope_id TEXT, period_from INTEGER, period_to INTEGER, trigger TEXT, phase TEXT,
  message TEXT, started_at INTEGER, updated_at INTEGER, finished_at INTEGER, artifact_sha256 TEXT, artifact_bytes INTEGER,
  PRIMARY KEY (host_id, id)
);
CREATE TABLE peer_usage_events (
  host_id TEXT NOT NULL, id TEXT NOT NULL,
  ts INTEGER, source TEXT, component TEXT, provider TEXT, model TEXT, task_id TEXT, run_id TEXT, scope TEXT,
  characters INTEGER, estimated_input_tokens INTEGER, actual_input_tokens INTEGER, actual_output_tokens INTEGER,
  actual_total_tokens INTEGER, cached_input_tokens INTEGER,
  PRIMARY KEY (host_id, id)
);
