-- 0016-artifacts: the M7 agent resource library (KAI-115, MVP B3, outline 3.8).
-- Numbered at merge in landing order. Spec: docs/modules/m7-library.md section 4.
-- Tests: packages/library/test/store.test.mjs, services/kairosd/test/library.test.mjs.
--   artifacts      one immutable row per committed version. Bytes live in the content-addressed
--                  blob store at <support>/artifacts/sha256/<2>/<digest>; the row commits only
--                  after the blob is synced at that path (master plan section 2.1 rule 3).
--                  The head of a (task_id, relative_path) name is the row nothing supersedes.
--   library_links  link records (URL or file, label, type) in recorded order; unlink keeps the
--                  row and sets removed_at.

CREATE TABLE artifacts (
  id              TEXT PRIMARY KEY,
  task_id         TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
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
  supersedes      TEXT REFERENCES artifacts(id) ON DELETE RESTRICT,
  created_at      INTEGER NOT NULL
);
CREATE INDEX artifacts_task_name ON artifacts (task_id, relative_path, created_at);
CREATE INDEX artifacts_task_created ON artifacts (task_id, created_at, id);
CREATE INDEX artifacts_hash ON artifacts (hash);
CREATE UNIQUE INDEX artifacts_supersedes ON artifacts (supersedes) WHERE supersedes IS NOT NULL;

CREATE TABLE library_links (
  id            TEXT PRIMARY KEY,
  task_id       TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  target_kind   TEXT NOT NULL CHECK (target_kind IN ('url', 'file')),
  target        TEXT NOT NULL CHECK (length(target) BETWEEN 1 AND 2048),
  label         TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 200),
  link_type     TEXT NOT NULL CHECK (length(link_type) BETWEEN 1 AND 32 AND link_type NOT GLOB '*[^a-z_]*'),
  position      INTEGER NOT NULL CHECK (position >= 1),
  producer_kind TEXT NOT NULL CHECK (producer_kind IN ('agent', 'user', 'system')),
  producer_id   TEXT,
  created_at    INTEGER NOT NULL,
  removed_at    INTEGER,
  UNIQUE (task_id, position)
);
