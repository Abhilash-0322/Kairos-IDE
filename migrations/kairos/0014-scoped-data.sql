-- 0014-scoped-data: the placement index of scoped facts (B1; master plan M5 table list, M6 section 2;
-- outline 2.2). One row per fact line (`- <fact>`, M6 section 6 "eligible lines") of a scope file:
-- user/data.md, projects/<id>/data.md, tasks/<KEY>/data.md. The file on disk stays the authority
-- (disk wins): every context rescan re-derives a file's rows from its current lines, keeping the
-- provenance of lines that are still there. P4's `project` stage then records who placed a fact.
-- Like context_files, the table is derived: deleting its rows and rescanning rebuilds every fact,
-- with authored provenance for lines whose placement is no longer known.
-- Times are INTEGER Unix milliseconds, UTC (M5 section 4.1).

CREATE TABLE scoped_data (
  -- The scope file this fact is a line of (a context_files path). Not a foreign key: identity links go
  -- by ID (M8-C1), and a file can be indexed before or without its project or task row.
  path          TEXT NOT NULL,
  -- 1-based position among the file's fact lines, in file order (newest is highest).
  ordinal       INTEGER NOT NULL CHECK (ordinal >= 1),
  scope         TEXT NOT NULL CHECK (scope IN ('user', 'project', 'task')),
  -- 'user' for the user scope, else the scope folder's name: the project ID or the task key.
  target_id     TEXT NOT NULL CHECK (length(target_id) BETWEEN 1 AND 128),
  -- The owning project or task, when the scope folder names one that exists; NULL otherwise.
  project_id    TEXT REFERENCES projects (id) ON DELETE RESTRICT,
  task_id       TEXT REFERENCES tasks (id) ON DELETE RESTRICT,
  -- The line's text after "- ". Authored lines can exceed the 200-character placement rule.
  fact          TEXT NOT NULL CHECK (length(fact) >= 1),
  -- 'authored' when no placement is known for the line (a person wrote it, or it predates the index).
  source        TEXT NOT NULL CHECK (source IN ('authored', 'agent_event', 'explicit_place', 'prompt_capture')),
  placer_id     TEXT,
  placed_at     INTEGER,
  -- UTF-8 bytes of the stored line, "- " and the trailing newline included (M6 section 3).
  byte_cost     INTEGER NOT NULL CHECK (byte_cost >= 3),
  first_seen_at INTEGER NOT NULL,
  PRIMARY KEY (path, ordinal),
  CHECK ((scope = 'user') = (target_id = 'user')),
  CHECK (project_id IS NULL OR scope = 'project'),
  CHECK (task_id IS NULL OR scope = 'task'),
  CHECK ((source = 'authored') = (placed_at IS NULL)),
  CHECK (placer_id IS NULL OR source <> 'authored')
);

CREATE INDEX scoped_data_target ON scoped_data (scope, target_id);
CREATE INDEX scoped_data_project ON scoped_data (project_id) WHERE project_id IS NOT NULL;
CREATE INDEX scoped_data_task ON scoped_data (task_id) WHERE task_id IS NOT NULL;
