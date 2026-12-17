-- 0026-sync-files: M21 section 7 (KAI-193 lane L3), the shared file manifest and its local state.
-- Additive only: three new tables, nothing existing changes. Nothing reads or writes them until
-- the sync engine (L1) registers `sync_files` and the setting `sync.enabled` is on.
--
-- sync_files (class shared, synced by the M21 engine, per-field last-writer-wins by HLC): one row per
-- synced file in a project folder (projects/<id>/), a task folder (tasks/<KEY>/), or the user scope
-- (user/). Every column syncs.
--   id              sha256 of "<scope>\0<owner_id or ''>\0<path>", first 32 hex characters, so two hosts
--                   that create the same path independently name the same row.
--   owner_id        the project ID, or the TASK ID (never the key): a task key rename (M21 section 5.3)
--                   moves the folder on disk but changes no manifest row, so every file keeps its history.
--   project_id      the subscription scope (the engine's projectOf). User scope files belong to the
--                   always-subscribed "All" project (00000000-0000-7000-8000-000000000000).
--   path            relative to the scope folder, '/' separators, never '..'.
--   sha256, size    the content; sha256 is NULL exactly when deleted = 1.
--   hlc, origin_host_id   when and where this version was recorded.
--   base_sha256     the version the origin host had synced when it recorded this one (its parent).
--                   A host whose synced version equals it fast-forwards; any other host merges.
CREATE TABLE sync_files (
  id              TEXT PRIMARY KEY,
  scope           TEXT NOT NULL CHECK (scope IN ('project', 'task', 'user')),
  owner_id        TEXT,
  project_id      TEXT NOT NULL,
  path            TEXT NOT NULL,
  sha256          TEXT,
  size            INTEGER NOT NULL DEFAULT 0,
  hlc             TEXT NOT NULL,
  origin_host_id  TEXT NOT NULL,
  deleted         INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
  base_sha256     TEXT,
  CHECK ((scope = 'user') = (owner_id IS NULL)),
  CHECK ((deleted = 1) = (sha256 IS NULL))
);
CREATE INDEX sync_files_project ON sync_files (project_id);
CREATE INDEX sync_files_owner ON sync_files (scope, owner_id);

-- sync_files_local (class local, never sent): what this host's disk held at its last reconcile.
--   synced_*        the manifest version this host's disk matched last (NULL sha256: no file).
--   disk_size, disk_mtime_ms   the stat of that file, so a scan hashes only files whose stat changed.
--   fetch_state     NULL when disk matches the manifest; 'eager' (queued now), 'lazy' (over 1 MB, fetched
--                   when opened), or 'failed' (no peer had it; retried at the next scan) otherwise.
CREATE TABLE sync_files_local (
  id                  TEXT PRIMARY KEY,
  synced_sha256       TEXT,
  synced_hlc          TEXT,
  synced_origin       TEXT,
  synced_base_sha256  TEXT,
  disk_size           INTEGER,
  disk_mtime_ms       INTEGER,
  fetch_state         TEXT CHECK (fetch_state IN ('eager', 'lazy', 'failed')),
  updated_at          INTEGER NOT NULL
);

-- sync_file_conflicts (class shared): one row per conflict copy (M21 section 7, merge rule 2). The copy
-- itself is an ordinary sync_files row at copy_path. resolved_at is set when the copy is deleted, so
-- the Devices screen counts only copies someone still has to look at.
CREATE TABLE sync_file_conflicts (
  id              TEXT PRIMARY KEY,
  file_id         TEXT NOT NULL,
  project_id      TEXT NOT NULL,
  scope           TEXT NOT NULL CHECK (scope IN ('project', 'task', 'user')),
  owner_id        TEXT,
  path            TEXT NOT NULL,
  copy_path       TEXT NOT NULL,
  kept_sha256     TEXT NOT NULL,
  kept_hlc        TEXT NOT NULL,
  kept_origin     TEXT NOT NULL,
  copy_sha256     TEXT NOT NULL,
  copy_hlc        TEXT NOT NULL,
  copy_origin     TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  created_by      TEXT NOT NULL,
  resolved_at     INTEGER
);
CREATE INDEX sync_file_conflicts_project ON sync_file_conflicts (project_id, resolved_at);
