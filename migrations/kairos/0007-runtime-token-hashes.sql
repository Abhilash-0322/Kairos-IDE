-- runtime-token-hashes: M5 section 4.2 "Runtime token hashes" (HR-D4-2 A, KAI023-AP2), outline 1.7
-- (KAI-040). Pending: KAI-021 numbers it at merge, in landing order. Test:
-- services/kairosd/test/launch-migration.test.mjs.
-- Each value is the lowercase hex SHA-256 of a 256-bit random runtime token (M8 section 8.4). Both
-- are set in the transaction that starts a generation and nulled in the one that ends it, so a
-- stale token matches nothing. The tokens themselves are never stored.

ALTER TABLE sessions ADD COLUMN hook_token_hash TEXT
  CHECK (hook_token_hash IS NULL OR (length(hook_token_hash) = 64 AND hook_token_hash NOT GLOB '*[^0-9a-f]*'));

ALTER TABLE sessions ADD COLUMN report_token_hash TEXT
  CHECK ((report_token_hash IS NULL) = (hook_token_hash IS NULL)
     AND (report_token_hash IS NULL OR (length(report_token_hash) = 64 AND report_token_hash NOT GLOB '*[^0-9a-f]*')));

-- `hello` and `agent.report` find the session a runtime token speaks for (M5 section 4.2 indexes).
CREATE UNIQUE INDEX sessions_hook_token_hash ON sessions(hook_token_hash) WHERE hook_token_hash IS NOT NULL;
CREATE UNIQUE INDEX sessions_report_token_hash ON sessions(report_token_hash) WHERE report_token_hash IS NOT NULL;
