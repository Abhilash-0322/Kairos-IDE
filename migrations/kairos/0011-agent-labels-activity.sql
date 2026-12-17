-- 0011-agent-labels-activity: what each agent runs and what it is doing now (KAI-104, additive).
-- Numbered at merge in landing order; KAI-103 takes 0012 if it needs one.
-- Tests: packages/domain/test/agent-activity.test.mjs, services/kairosd/test/agent-activity.test.mjs.
--   cli         the CLI the agent runs ("claude", "codex", "kimi", "shell", or argv[0]'s basename);
--               NULL when unknown. Written by session.create from provider and provider_options.
--   model       the model flag the launch passed (codex/kimi -m, claude --model); NULL for the default.
--   effort      the reasoning effort the launch asked for; NULL for the CLI's default.
--   activity    one live phrase about the agent's current work (agent.activity); NULL when unset.
--               Trimmed, one line, 1 to 60 code points; the domain handler enforces the shape.
--   activity_at INTEGER Unix milliseconds, UTC, of the last activity write; NULL when unset.
-- The launch labels and the activity line are observations, not user labels, so neither bumps
-- `agents.revision` (agent.update's expected revision stays about title and description).
-- Plain nullable ADD COLUMN, so existing rows migrate in place with no rebuild.

ALTER TABLE agents ADD COLUMN cli TEXT;
ALTER TABLE agents ADD COLUMN model TEXT;
ALTER TABLE agents ADD COLUMN effort TEXT;
ALTER TABLE agents ADD COLUMN activity TEXT;
ALTER TABLE agents ADD COLUMN activity_at INTEGER CHECK (activity_at IS NULL OR activity_at >= 0);
