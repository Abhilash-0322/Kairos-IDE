-- 0022-attention-notice: KAI-156 `kairos notify`. A notice is an attention record (kind
-- 'requested', reason 'notify') that also carries a title, a body and an optional attached
-- Markdown file copied into the task folder. The notice lives in one nullable JSON column, so
-- every existing row and every existing writer stays valid (NULL on all other records).
-- A notice sent outside an agent session is task-scoped: scope 'task', a task_id and no agent
-- (scope has no CHECK, and `CHECK (scope = 'agent' OR session_id IS NULL)` still holds).
-- Body shape: {"title": text, "body": text, "file": null | {"name", "path", "bytes", "sha256",
-- "source_path"}}; path is relative to <support>/tasks/<KEY>/ (docs/modules/m20-attention.md).
-- Tests: packages/domain/test/attention-notice.test.mjs, services/kairosd/test/notify.test.mjs.
ALTER TABLE attention ADD COLUMN notice_json TEXT CHECK (notice_json IS NULL OR json_valid(notice_json));
