-- 0001-core: M5 section 4.2 Phase 1 core tables, section 4.3 triggers, section 6.1 journal.
-- observations (outline 1.6), usage_events (1.8), completions and attention (1.9) arrive in
-- their own migrations; outline 1.7 adds the sessions token-hash columns (KAI023-AP2).
-- IDs are lowercase UUIDv7 TEXT; times are INTEGER Unix milliseconds, UTC (section 4.1).
-- Every foreign key is ON DELETE RESTRICT; Phase 1 has no cascade.

CREATE TABLE schema_migrations (
  version     INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  checksum    TEXT NOT NULL,
  applied_at  INTEGER NOT NULL,
  app_version TEXT NOT NULL
);

CREATE TABLE projects (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  settings_scope TEXT,
  created_at     INTEGER NOT NULL,
  revision       INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE repositories (
  id              TEXT PRIMARY KEY,
  machine_id      TEXT NOT NULL,
  common_dir      TEXT NOT NULL,
  primary_path    TEXT NOT NULL,
  integration_ref TEXT NOT NULL DEFAULT 'refs/heads/main',
  created_at      INTEGER NOT NULL,
  UNIQUE (machine_id, common_dir)
);

CREATE TABLE project_repositories (
  project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT,
  PRIMARY KEY (project_id, repository_id)
);

CREATE TABLE tasks (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  key        TEXT NOT NULL UNIQUE,
  title      TEXT NOT NULL,
  status     TEXT NOT NULL,
  order_key  TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revision   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX tasks_project_order ON tasks(project_id, order_key);

CREATE TABLE agents (
  id                  TEXT PRIMARY KEY,
  task_id             TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  provider            TEXT NOT NULL,
  provider_session_id TEXT,
  title               TEXT,
  description         TEXT,
  stage               TEXT NOT NULL DEFAULT 'backlog',
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  revision            INTEGER NOT NULL DEFAULT 0,
  UNIQUE (id, task_id)
);
CREATE INDEX agents_task ON agents(task_id);
CREATE UNIQUE INDEX agents_provider_session ON agents(provider, provider_session_id)
  WHERE provider_session_id IS NOT NULL;

CREATE TABLE workspaces (
  id             TEXT PRIMARY KEY,
  repository_id  TEXT NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT,
  task_id        TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
  kind           TEXT NOT NULL CHECK (kind IN ('primary','linked')),
  machine_id     TEXT NOT NULL,
  immutable_path TEXT NOT NULL,
  branch         TEXT,
  base_oid       TEXT,
  state          TEXT NOT NULL CHECK (state IN ('provisioning','ready','missing','trashed','purged','failed')),
  trash_path     TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  revision       INTEGER NOT NULL DEFAULT 0,
  UNIQUE (machine_id, immutable_path),
  CHECK ((kind = 'primary') = (task_id IS NULL))
);
CREATE INDEX workspaces_task ON workspaces(task_id);
CREATE INDEX workspaces_repository ON workspaces(repository_id);

CREATE TABLE workspace_assignments (
  agent_id     TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE RESTRICT,
  workspace_id TEXT NOT NULL UNIQUE REFERENCES workspaces(id) ON DELETE RESTRICT,
  assigned_at  INTEGER NOT NULL
);

-- KAI023-AP5: task_id is required and the composite key makes the agent one of that task.
CREATE TABLE sessions (
  id               TEXT PRIMARY KEY,
  task_id          TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  agent_id         TEXT NOT NULL,
  workspace_id     TEXT NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  runtime_id       TEXT NOT NULL UNIQUE,
  epoch            INTEGER NOT NULL CHECK (epoch >= 1),
  state            TEXT NOT NULL,
  terminating      INTEGER NOT NULL DEFAULT 0 CHECK (terminating IN (0,1)),
  ended            TEXT,
  host_instance_id TEXT,
  exit_json        TEXT CHECK (exit_json IS NULL OR json_valid(exit_json)),
  remediation      TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  revision         INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (agent_id, task_id) REFERENCES agents(id, task_id) ON DELETE RESTRICT
);
CREATE INDEX sessions_task ON sessions(task_id);
CREATE INDEX sessions_agent ON sessions(agent_id);

CREATE TABLE command_receipts (
  command_id   TEXT PRIMARY KEY,
  command_type TEXT NOT NULL,
  input_hash   TEXT NOT NULL,
  client_role  TEXT NOT NULL,
  result_json  TEXT NOT NULL CHECK (json_valid(result_json)),
  committed_at INTEGER NOT NULL
);

CREATE TABLE operations (
  id               TEXT PRIMARY KEY,
  kind             TEXT NOT NULL,
  phase            TEXT NOT NULL CHECK (phase IN
                     ('intended','applying','compensating','review',
                      'applied','failed','compensated','resolved')),
  resource_id      TEXT NOT NULL,
  recovery_payload TEXT NOT NULL CHECK (json_valid(recovery_payload)
                     AND length(CAST(recovery_payload AS BLOB)) <= 65536),
  step             TEXT,
  parent_id        TEXT REFERENCES operations(id) ON DELETE RESTRICT,
  command_id       TEXT UNIQUE,
  command_type     TEXT,
  input_hash       TEXT,
  client_role      TEXT,
  task_id          TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
  attempt          INTEGER NOT NULL DEFAULT 1,
  outcome_json     TEXT CHECK (outcome_json IS NULL OR json_valid(outcome_json)),
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  finished_at      INTEGER,
  CHECK ((command_id IS NULL) = (command_type IS NULL)
     AND (command_id IS NULL) = (input_hash IS NULL)
     AND (command_id IS NULL) = (client_role IS NULL))
);
CREATE UNIQUE INDEX operations_one_open_per_resource ON operations(resource_id)
  WHERE phase IN ('intended','applying','compensating','review');
CREATE INDEX operations_parent ON operations(parent_id);
CREATE INDEX operations_task ON operations(task_id);

-- events.command_id is deferred: the receipt is written last in its transaction (section 4.2).
-- events.operation_id is immediate: an event naming an operation follows openOperation (NEW-M5-4).
CREATE TABLE events (
  seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  aggregate_type TEXT NOT NULL,
  aggregate_id   TEXT NOT NULL,
  type           TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  occurred_at    INTEGER NOT NULL,
  command_id     TEXT REFERENCES command_receipts(command_id) ON DELETE RESTRICT
                   DEFERRABLE INITIALLY DEFERRED,
  operation_id   TEXT REFERENCES operations(id) ON DELETE RESTRICT,
  payload_json   TEXT NOT NULL CHECK (json_valid(payload_json))
);
CREATE INDEX events_aggregate ON events(aggregate_id, seq);
CREATE INDEX events_command ON events(command_id) WHERE command_id IS NOT NULL;

-- Section 6.2 legal phase transitions. Every pair not listed is refused.
CREATE TABLE operation_transitions (
  from_phase TEXT NOT NULL,
  to_phase   TEXT NOT NULL,
  PRIMARY KEY (from_phase, to_phase)
);
INSERT INTO operation_transitions (from_phase, to_phase) VALUES
  ('intended', 'applying'), ('intended', 'failed'), ('intended', 'review'),
  ('applying', 'applying'), ('applying', 'applied'), ('applying', 'failed'),
  ('applying', 'compensating'), ('applying', 'review'),
  ('compensating', 'compensating'), ('compensating', 'compensated'), ('compensating', 'review'),
  ('review', 'resolved');

-- Section 4.3 triggers. SQLite gives each trigger one event.
CREATE TRIGGER workspaces_immutable
BEFORE UPDATE OF repository_id, task_id, kind, machine_id, immutable_path, branch ON workspaces
WHEN NEW.repository_id IS NOT OLD.repository_id OR NEW.task_id IS NOT OLD.task_id
  OR NEW.kind IS NOT OLD.kind OR NEW.machine_id IS NOT OLD.machine_id
  OR NEW.immutable_path IS NOT OLD.immutable_path OR NEW.branch IS NOT OLD.branch
BEGIN SELECT RAISE(ABORT, 'workspace identity is immutable'); END;

CREATE TRIGGER workspace_assignments_immutable
BEFORE UPDATE ON workspace_assignments
BEGIN SELECT RAISE(ABORT, 'workspace assignment is immutable'); END;

CREATE TRIGGER tasks_identity_immutable
BEFORE UPDATE OF project_id, key ON tasks
WHEN NEW.project_id IS NOT OLD.project_id OR NEW.key IS NOT OLD.key
BEGIN SELECT RAISE(ABORT, 'task identity is immutable'); END;

CREATE TRIGGER agents_identity_immutable
BEFORE UPDATE OF task_id, provider, provider_session_id ON agents
WHEN NEW.task_id IS NOT OLD.task_id OR NEW.provider IS NOT OLD.provider
  OR (OLD.provider_session_id IS NOT NULL AND NEW.provider_session_id IS NOT OLD.provider_session_id)
BEGIN SELECT RAISE(ABORT, 'agent identity is immutable'); END;

CREATE TRIGGER sessions_identity_immutable
BEFORE UPDATE OF task_id, agent_id, workspace_id ON sessions
WHEN NEW.task_id IS NOT OLD.task_id OR NEW.agent_id IS NOT OLD.agent_id
  OR NEW.workspace_id IS NOT OLD.workspace_id
BEGIN SELECT RAISE(ABORT, 'session identity is immutable'); END;

CREATE TRIGGER operations_phase_legal
BEFORE UPDATE OF phase ON operations
WHEN NOT EXISTS (SELECT 1 FROM operation_transitions
                 WHERE from_phase = OLD.phase AND to_phase = NEW.phase)
BEGIN SELECT RAISE(ABORT, 'illegal operation phase transition'); END;

CREATE TRIGGER operations_identity_immutable
BEFORE UPDATE OF id, kind, resource_id, parent_id, command_id, command_type, input_hash, client_role
ON operations
WHEN NEW.id IS NOT OLD.id OR NEW.kind IS NOT OLD.kind OR NEW.resource_id IS NOT OLD.resource_id
  OR NEW.parent_id IS NOT OLD.parent_id OR NEW.command_id IS NOT OLD.command_id
  OR NEW.command_type IS NOT OLD.command_type OR NEW.input_hash IS NOT OLD.input_hash
  OR NEW.client_role IS NOT OLD.client_role
BEGIN SELECT RAISE(ABORT, 'operation identity is immutable'); END;

-- Created after the seed rows above. A migration that changes the legal pairs drops
-- and recreates these in the same transaction.
CREATE TRIGGER operation_transitions_fixed_insert
BEFORE INSERT ON operation_transitions
BEGIN SELECT RAISE(ABORT, 'operation transitions are fixed by migration'); END;

CREATE TRIGGER operation_transitions_fixed_update
BEFORE UPDATE ON operation_transitions
BEGIN SELECT RAISE(ABORT, 'operation transitions are fixed by migration'); END;

CREATE TRIGGER operation_transitions_fixed_delete
BEFORE DELETE ON operation_transitions
BEGIN SELECT RAISE(ABORT, 'operation transitions are fixed by migration'); END;

CREATE TRIGGER events_append_only_update
BEFORE UPDATE ON events
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;

CREATE TRIGGER events_append_only_delete
BEFORE DELETE ON events
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
