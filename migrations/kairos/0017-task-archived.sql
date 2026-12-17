-- 0017-task-archived: the queue's archive flag on `tasks` (KAI-119, outline 3.4, M16 queue
-- operations). Test: services/kairosd/test/task-update.test.mjs (archive cases).
-- Numbered at merge in landing order; renumber if another lane lands 0017 first.
--   archived 0 or 1; existing rows become 0. Archive hides a task from the queue rail's Focus
--            and Completed lists without changing its status or running cleanup; unarchive
--            brings it back where it was. Set through task.update like `pinned`.
-- Plain ADD COLUMN with a constant default, so existing rows migrate in place with no rebuild.

ALTER TABLE tasks ADD COLUMN archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1));
