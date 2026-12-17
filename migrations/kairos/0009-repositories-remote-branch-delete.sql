-- 0009-repositories-remote-branch-delete: numbered at merge in landing order (KAI-088).
-- M9 section 7.6 (KAI-088 lane C; HR1: C, Haelyra 2026-11-15): remote branch deletion is a
-- per-repository opt-in, off by default, because deleting a remote branch is outward-facing.
-- Only `repository.configure` sets it; `workspace.remote_delete` and cleanup's remote step read it.
ALTER TABLE repositories ADD COLUMN remote_branch_delete INTEGER NOT NULL DEFAULT 0
  CHECK (remote_branch_delete IN (0, 1));
