-- 0013-project-task-prefix: a project's own task prefix (KAI-110 lane 3, the project wizard).
-- Numbered at merge in landing order. Focus Queue asks for it in "Create a project" step 1:
-- "The letters before each task number. For example, APP creates APP-001 and APP-002."
-- Tests: packages/domain/test/placement.test.mjs, services/kairosd/test/project-setup.test.mjs.
--   task_prefix  2 to 5 uppercase ASCII letters, or NULL for a project made before the wizard
--                (placement then falls back to taskPrefixFor(name)). Unique when set, so a key
--                prefix names one project. Keyless task.create and placement mint <PREFIX>-NNN.
-- Plain nullable ADD COLUMN, so existing rows migrate in place with no rebuild.

ALTER TABLE projects ADD COLUMN task_prefix TEXT
  CHECK (task_prefix IS NULL OR (length(task_prefix) BETWEEN 2 AND 5 AND task_prefix NOT GLOB '*[^A-Z]*'));
CREATE UNIQUE INDEX projects_task_prefix ON projects (task_prefix) WHERE task_prefix IS NOT NULL;
