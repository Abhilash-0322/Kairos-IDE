-- 0019-agent-resolution: how the user finished an agent (KAI-125 lane B, Supervise resolve
-- button). Test: services/kairosd/test/agent-resolution.test.mjs.
-- Numbered at merge in landing order; renumber if another lane lands 0019 first.
--   resolution  NULL (open), 'completed', 'closed', or 'archived'. A user label like title:
--               set through agent.update, which bumps revision. A relaunch or resume that
--               starts a new session generation clears it.
--   resolved_at NULL, or the RFC 3339 time the current resolution was set; kairosd sets it
--               with the resolution and clears it with null.
-- Plain ADD COLUMN with no default, so existing rows migrate in place as open (NULL).

ALTER TABLE agents ADD COLUMN resolution TEXT NULL CHECK (resolution IN ('completed', 'closed', 'archived'));
ALTER TABLE agents ADD COLUMN resolved_at TEXT NULL;
