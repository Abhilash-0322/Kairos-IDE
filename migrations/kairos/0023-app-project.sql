-- 0023-app-project: KAI-187 the built-in "All" project, Kairos's app-scope project.
-- Every install has exactly one, created here so a new database and an upgraded one both get it.
-- Choosing All in the project menu shows every project's tasks, agents, schedules and canvases
-- live, and All holds its own tasks that belong to no other project (placement's former "Other"
-- inbox). All's data.md is the user scope, <support>/user/data.md, not a project folder file.
--   id              fixed: 00000000-0000-7000-8000-000000000000 (APP_PROJECT_ID in
--                   packages/domain/src/ids.ts). It passes the UUIDv7 check, and project.list
--                   orders by id, so All is listed first on every client.
--   settings_scope  'app' marks the app-scope project; every other row keeps NULL.
--   task_prefix     'ALL' (ALL-001, ...), or NULL when a user project already holds ALL
--                   (placement then derives one from the name).
-- INSERT OR IGNORE keeps the migration a no-op on a database that already has the row.
-- Tests: packages/storage/test/app-project.test.mjs.
INSERT OR IGNORE INTO projects (id, name, settings_scope, created_at, task_prefix)
SELECT '00000000-0000-7000-8000-000000000000', 'All', 'app', CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER),
  CASE WHEN EXISTS (SELECT 1 FROM projects WHERE task_prefix = 'ALL') THEN NULL ELSE 'ALL' END;
