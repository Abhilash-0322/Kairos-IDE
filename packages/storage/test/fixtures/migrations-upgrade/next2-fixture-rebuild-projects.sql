-- kairos:foreign-keys-off
-- Test fixture for M5-C7: SQLite's twelve-step rebuild of a referenced table.
CREATE TABLE projects_new (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL CHECK (length(name) > 0),
  settings_scope TEXT,
  created_at     INTEGER NOT NULL,
  revision       INTEGER NOT NULL DEFAULT 0
);
INSERT INTO projects_new (id, name, settings_scope, created_at, revision)
  SELECT id, name, settings_scope, created_at, revision FROM projects;
DROP TABLE projects;
ALTER TABLE projects_new RENAME TO projects;
