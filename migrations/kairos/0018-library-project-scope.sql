-- kairos:foreign-keys-off (SQLite's twelve-step rebuild; the runner checks foreign_key_check before commit)
-- 0018-library-project-scope: the M7 library belongs to projects, not tasks (Haelyra, 2026-12-02,
-- KAI-115). Tasks are ephemeral; projects are not. Numbered at merge in landing order.
-- Spec: docs/modules/m7-library.md section 4. Tests: packages/library/test/store.test.mjs,
-- services/kairosd/test/library.test.mjs, packages/storage/test/constraints.test.mjs.
--   project_id      the owner. Every artifact and link belongs to exactly one project.
--   module_id       NULL for a project-wide resource, else the development-process module it
--                   serves (development.json `modules[].id`, lowercase, for example `m7`). A task
--                   linked to that module draws it into its view.
--   origin_task_id  provenance only: the task whose agent or user committed it, or NULL. Closing or
--                   archiving that task never removes the resource.
-- The head of a name is now per (project_id, module_id, relative_path). Rows from 0016 keep their
-- IDs, bytes and version chains: project_id comes from their task, module_id is NULL, and the old
-- task_id becomes origin_task_id. SQLite cannot drop NOT NULL in place, so both tables rebuild.

CREATE TABLE artifacts_0017 (
  id              TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  module_id       TEXT CHECK (module_id IS NULL OR (length(module_id) BETWEEN 1 AND 32 AND module_id NOT GLOB '*[^a-z0-9_.-]*')),
  origin_task_id  TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
  workspace_id    TEXT REFERENCES workspaces(id) ON DELETE RESTRICT,
  kind            TEXT NOT NULL CHECK (kind IN ('document', 'evidence', 'prototype', 'report', 'other')),
  relative_path   TEXT NOT NULL CHECK (length(CAST(relative_path AS BLOB)) BETWEEN 1 AND 255),
  hash            TEXT NOT NULL CHECK (length(hash) = 64 AND hash NOT GLOB '*[^0-9a-f]*'),
  size            INTEGER NOT NULL CHECK (size >= 0),
  media_type      TEXT NOT NULL CHECK (length(media_type) BETWEEN 1 AND 255),
  retention_class TEXT NOT NULL CHECK (retention_class IN ('pinned', 'task', 'cache')),
  redaction       TEXT NOT NULL CHECK (redaction IN ('clean', 'redacted')),
  producer_kind   TEXT NOT NULL CHECK (producer_kind IN ('agent', 'user', 'system')),
  producer_id     TEXT,
  label           TEXT CHECK (label IS NULL OR length(label) BETWEEN 1 AND 200),
  doc_role        TEXT CHECK (doc_role IS NULL OR (kind = 'document' AND doc_role IN ('guide', 'architecture', 'reference', 'plan', 'decision'))),
  supersedes      TEXT REFERENCES artifacts_0017(id) ON DELETE RESTRICT,
  created_at      INTEGER NOT NULL
);
INSERT INTO artifacts_0017 (id, project_id, module_id, origin_task_id, workspace_id, kind, relative_path, hash, size, media_type,
                            retention_class, redaction, producer_kind, producer_id, label, doc_role, supersedes, created_at)
  SELECT a.id, t.project_id, NULL, a.task_id, a.workspace_id, a.kind, a.relative_path, a.hash, a.size, a.media_type,
         a.retention_class, a.redaction, a.producer_kind, a.producer_id, a.label, a.doc_role, a.supersedes, a.created_at
  FROM artifacts a JOIN tasks t ON t.id = a.task_id
  ORDER BY a.created_at, a.id;

CREATE TABLE library_links_0017 (
  id             TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  module_id      TEXT CHECK (module_id IS NULL OR (length(module_id) BETWEEN 1 AND 32 AND module_id NOT GLOB '*[^a-z0-9_.-]*')),
  origin_task_id TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
  target_kind    TEXT NOT NULL CHECK (target_kind IN ('url', 'file')),
  target         TEXT NOT NULL CHECK (length(target) BETWEEN 1 AND 2048),
  label          TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 200),
  link_type      TEXT NOT NULL CHECK (length(link_type) BETWEEN 1 AND 32 AND link_type NOT GLOB '*[^a-z_]*'),
  position       INTEGER NOT NULL CHECK (position >= 1),
  producer_kind  TEXT NOT NULL CHECK (producer_kind IN ('agent', 'user', 'system')),
  producer_id    TEXT,
  created_at     INTEGER NOT NULL,
  removed_at     INTEGER,
  UNIQUE (project_id, position)
);
-- Positions renumber per project in recorded order (a project's tasks each started at 1).
INSERT INTO library_links_0017 (id, project_id, module_id, origin_task_id, target_kind, target, label, link_type, position,
                                producer_kind, producer_id, created_at, removed_at)
  SELECT l.id, t.project_id, NULL, l.task_id, l.target_kind, l.target, l.label, l.link_type,
         ROW_NUMBER() OVER (PARTITION BY t.project_id ORDER BY l.created_at, l.position, l.id),
         l.producer_kind, l.producer_id, l.created_at, l.removed_at
  FROM library_links l JOIN tasks t ON t.id = l.task_id;

DROP TABLE library_links;
DROP TABLE artifacts;
ALTER TABLE artifacts_0017 RENAME TO artifacts;
ALTER TABLE library_links_0017 RENAME TO library_links;

CREATE INDEX artifacts_scope_name ON artifacts (project_id, module_id, relative_path, created_at);
CREATE INDEX artifacts_project_created ON artifacts (project_id, created_at, id);
CREATE INDEX artifacts_origin_task ON artifacts (origin_task_id) WHERE origin_task_id IS NOT NULL;
CREATE INDEX artifacts_hash ON artifacts (hash);
CREATE UNIQUE INDEX artifacts_supersedes ON artifacts (supersedes) WHERE supersedes IS NOT NULL;
CREATE INDEX library_links_origin_task ON library_links (origin_task_id) WHERE origin_task_id IS NOT NULL;
