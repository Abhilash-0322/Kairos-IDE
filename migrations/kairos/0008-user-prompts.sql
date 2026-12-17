-- 0008-user-prompts: stored user prompts (Haelyra, KAI-088 D1 option A, 2026-11-24). Numbered at
-- merge in landing order. Test: services/kairosd/test/context-placement.test.mjs.
-- One row per UserPromptSubmit the hook client forwarded while `capture.store_user_prompts` was on.
-- Retention class: task (kept while its task's records are kept). IDs are lowercase UUIDv7 TEXT;
-- times are INTEGER Unix milliseconds, UTC (M5 section 4.1).
-- `text` is well-formed UTF-8 cut on a code-point boundary to at most 61,440 bytes; `bytes` is its
-- UTF-8 length and `sha256` the hex SHA-256 of those bytes. `truncated` is 1 when the client or
-- kairosd shortened it. Rows are immutable.

CREATE TABLE user_prompts (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  runtime_epoch INTEGER NOT NULL CHECK (runtime_epoch >= 1),
  agent_id      TEXT NOT NULL,
  task_id       TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  provider      TEXT NOT NULL,
  received_at   INTEGER NOT NULL CHECK (received_at >= 0),
  sha256        TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  bytes         INTEGER NOT NULL CHECK (bytes >= 0 AND bytes <= 61440),
  truncated     INTEGER NOT NULL CHECK (truncated IN (0, 1)),
  text          TEXT NOT NULL
);
CREATE INDEX user_prompts_task_received ON user_prompts(task_id, received_at);

CREATE TRIGGER user_prompts_immutable
BEFORE UPDATE ON user_prompts
BEGIN SELECT RAISE(ABORT, 'user_prompts rows are immutable'); END;
