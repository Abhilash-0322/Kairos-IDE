-- 0010-task-card-fields: the Focus Queue task-card fields on `tasks` (KAI-091 lane 1, additive,
-- pending Haelyra's confirmation). Test: services/kairosd/test/task-update.test.mjs.
-- Numbered at merge in landing order: KAI-088 landed 0009 on main first (KAI-095 reconciliation).
-- `tasks.created_at` and `updated_at` already exist from 0001, so this migration adds only:
--   summary  the card's What/Why/How text; NULL when unset; at most 2,000 characters.
--   priority one of critical, high, medium, low; existing rows become `medium`.
--   pinned   0 or 1; existing rows become 0 (not pinned).
-- Plain ADD COLUMN with constant defaults, so existing rows migrate in place with no rebuild.

ALTER TABLE tasks ADD COLUMN summary TEXT CHECK (summary IS NULL OR length(summary) <= 2000);
ALTER TABLE tasks ADD COLUMN priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('critical', 'high', 'medium', 'low'));
ALTER TABLE tasks ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1));
