-- 0029-task-key-aliases: changing a project's task prefix (KAI-156 lane F, `project.update`;
-- option A, Haelyra 2026-12-07: a key may change only if the old key stays an alias of the same task
-- in the same transaction). Additive only: no existing row changes, and an older binary that never
-- writes task_key_aliases keeps working against this schema.
-- Tests: packages/storage/test/constraints.test.mjs, services/kairosd/test/project-update.test.mjs,
--        services/kairosd/test/sync-task-aliases.test.mjs, apps/cli/test/project-update.test.mjs.
--
-- task_key_aliases   a task's former key after a rekey (ECC-005 once ECC became ECX). Every lookup by
--                    key that misses tasks.key tries here, so an old key keeps naming the same task;
--                    a current key always wins over an alias. Unique ignoring case, as key lookups
--                    compare. Insert-only (never updated or deleted by Kairos), so a sync tombstone
--                    can never hide an alias. A shared M21 table: it reaches peers as captured
--                    changes (services/kairosd/src/sync/registry.ts). A project's former prefixes
--                    are the prefixes of its aliases and keys, so no separate table is needed.
-- tasks_identity_immutable (replaced) keeps 0024's rule (project_id never changes; a key changes only
--                    with key_epoch + 1) and adds one: a task may not take a key that is another
--                    task's alias, so an alias never names two tasks. project.update writes the alias
--                    row before the key UPDATE; M21 5.3 collision renames keep no alias (the old key
--                    then names the winning task; decision in the KAI-156 log).

CREATE TABLE task_key_aliases (
  key        TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 64),
  task_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX task_key_aliases_upper ON task_key_aliases (upper(key));
CREATE INDEX task_key_aliases_task ON task_key_aliases (task_id);

DROP TRIGGER tasks_identity_immutable;
CREATE TRIGGER tasks_identity_immutable
BEFORE UPDATE OF project_id, key ON tasks
WHEN NEW.project_id IS NOT OLD.project_id
  OR (NEW.key IS NOT OLD.key AND NEW.key_epoch IS NOT OLD.key_epoch + 1)
  OR (NEW.key IS NOT OLD.key AND EXISTS (SELECT 1 FROM task_key_aliases a WHERE upper(a.key) = upper(NEW.key) AND a.task_id <> OLD.id))
BEGIN SELECT RAISE(ABORT, 'task identity is immutable'); END;
