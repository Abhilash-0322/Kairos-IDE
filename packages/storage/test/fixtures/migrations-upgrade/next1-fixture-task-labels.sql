-- Test fixture for M5-C7: an additive migration.
CREATE TABLE fixture_task_labels (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  label   TEXT NOT NULL,
  PRIMARY KEY (task_id, label)
);
INSERT INTO fixture_task_labels (task_id, label) SELECT id, 'migrated' FROM tasks;
