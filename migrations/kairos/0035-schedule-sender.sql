-- 0035-schedule-sender: who sent a message to an agent, and whether they heard that it did not arrive (KAI-240, additive).
-- docs/modules/m8-task-agent.md section 3.7 (Undelivered messages).
-- Tests: services/kairosd/test/schedule-undelivered.test.mjs.
-- Numbered at merge in landing order; renumber if another lane lands 0035 first.
--   sender_agent_id  the agent whose shell sent a resume. NULL for a person, an agent on another Mac, or a CLI that
--                    names none. It only addresses the line about an undelivered message: it comes from the
--                    caller's shell, so it is never a permission or proof of who asked.
--   sender_told_at   INTEGER Unix milliseconds, UTC, when that sender, or the app in its place, was told. NULL while
--                    nobody was. 0 on resumes from before this migration: nobody is told about those.
-- Plain nullable ADD COLUMN, so existing rows migrate in place with no rebuild.

ALTER TABLE schedules ADD COLUMN sender_agent_id TEXT NULL CHECK (sender_agent_id IS NULL OR action = 'resume');
ALTER TABLE schedules ADD COLUMN sender_told_at INTEGER NULL CHECK (sender_told_at IS NULL OR (action = 'resume' AND sender_told_at >= 0));
UPDATE schedules SET sender_told_at = 0 WHERE action = 'resume';
