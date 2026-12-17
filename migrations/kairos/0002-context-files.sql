-- 0002-context-files: the path-and-hash index of the central context files (outline 1.4, M6 section 8;
-- proposal K35-AP1, decision D1 chose it 2026-11-16). The database only indexes; disk is the authority
-- for authored files, and the table is disposable: dropping it and rescanning rebuilds every row.
-- No foreign keys: project and task IDs are plain inputs, and a file can appear before its row exists.
-- Times are INTEGER Unix milliseconds, UTC (M5 section 4.1).

CREATE TABLE context_files (
  path           TEXT PRIMARY KEY,
  scope          TEXT NOT NULL CHECK (scope IN ('user', 'project', 'task')),
  owner_id       TEXT,
  kind           TEXT NOT NULL CHECK (kind IN ('data', 'plan', 'prd', 'agent-log', 'context', 'dashboard', 'evidence', 'canvas')),
  class          TEXT NOT NULL CHECK (class IN ('authored', 'generated')),
  state          TEXT NOT NULL CHECK (state IN ('present', 'missing')),
  sha256         TEXT,
  bytes          INTEGER,
  written_sha256 TEXT,
  flags_json     TEXT NOT NULL DEFAULT '[]',
  first_seen_at  INTEGER NOT NULL,
  last_seen_at   INTEGER NOT NULL,
  changed_at     INTEGER NOT NULL,
  CHECK ((scope = 'user') = (owner_id IS NULL))
);

CREATE INDEX context_files_owner ON context_files (scope, owner_id);
