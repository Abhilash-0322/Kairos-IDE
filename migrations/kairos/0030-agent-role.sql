-- 0030-agent-role: which agent orchestrates a task, and who still has to be told (KAI-236, additive).
-- Tests: services/kairosd/test/agent-role.test.mjs, services/kairosd/test/agent-role-daemon.test.mjs.
-- Numbered at merge in landing order; renumber if another lane lands 0030 first.
--   role            'orchestrator' or 'engineering': the contract role the agent works under. NULL until
--                   its first launch after this migration records one (agent.launch_role).
--   role_source     why: 'appointed' (the user, through agent.update), or the launch's own rule
--                   ('explicit', 'placement', 'prompt', 'default'). An appointment outranks every later launch.
--   role_notice     what the agent's conversation has not been told yet: 'appointed' (it is the
--                   orchestrator now), 'stepped_down' (it no longer is), or 'follow' (the task's
--                   orchestrator changed); NULL when it knows. kairosd types the message when the agent
--                   next waits for input, or a launch that carries Kairos's context clears it.
--   role_notice_at  INTEGER Unix milliseconds, UTC, when the notice was set; NULL with role_notice.
--                   Clearing compares it, so a newer change is never lost to an older delivery.
-- peer_agents gets the two label columns, so another Mac's orchestrator shows as one (M21 section 8);
-- the notice stays local to the Mac that runs the agent.
-- Plain nullable ADD COLUMN, so existing rows migrate in place with no rebuild.

ALTER TABLE agents ADD COLUMN role TEXT NULL CHECK (role IN ('engineering', 'orchestrator'));
ALTER TABLE agents ADD COLUMN role_source TEXT NULL CHECK (role_source IN ('appointed', 'explicit', 'placement', 'prompt', 'default'));
ALTER TABLE agents ADD COLUMN role_notice TEXT NULL CHECK (role_notice IN ('appointed', 'stepped_down', 'follow'));
ALTER TABLE agents ADD COLUMN role_notice_at INTEGER NULL CHECK (role_notice_at IS NULL OR role_notice_at >= 0);
CREATE INDEX agents_role_notice ON agents (role_notice_at) WHERE role_notice IS NOT NULL;
ALTER TABLE peer_agents ADD COLUMN role TEXT;
ALTER TABLE peer_agents ADD COLUMN role_source TEXT;
