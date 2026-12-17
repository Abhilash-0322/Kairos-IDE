-- 0027-sync-mirror-revision: KAI-193 lane L1, M21 section 4. Additive only. The peer_* mirrors
-- carry each owned row's revision, so a client acting on another Mac's agent, session, workspace,
-- completion, schedule, report or usage event sends the owner's current revision and passes its
-- optimistic-concurrency check (found by L5: a mirrored agent read revision 0). The sync registry
-- lists revision among the synced fields of these seven tables; mirror rows written before this
-- migration keep NULL until the owner's next change to that row.
ALTER TABLE peer_agents ADD COLUMN revision INTEGER;
ALTER TABLE peer_sessions ADD COLUMN revision INTEGER;
ALTER TABLE peer_workspaces ADD COLUMN revision INTEGER;
ALTER TABLE peer_completions ADD COLUMN revision INTEGER;
ALTER TABLE peer_schedules ADD COLUMN revision INTEGER;
ALTER TABLE peer_reports ADD COLUMN revision INTEGER;
ALTER TABLE peer_usage_events ADD COLUMN revision INTEGER;

-- R1 M1: onApplied reactions run at least once. Each apply that changes rows writes its applied
-- rows and key changes here in the same transaction; the engine deletes the row after the
-- reactions ran, and on start re-runs whatever a crash between commit and reactions left behind.
-- Local only, never synced.
CREATE TABLE sync_reactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  applied TEXT NOT NULL,
  key_changes TEXT NOT NULL
);

-- R1 M3: a snapshot row that cannot merge yet (its parent arrives later, or a constraint) waits
-- here and is retried with the parked log changes, never dropped. Local only, never synced.
CREATE TABLE sync_pending_rows (
  table_name TEXT NOT NULL,
  row_id     TEXT NOT NULL,
  row_json   TEXT NOT NULL CHECK (json_valid(row_json)),
  reason     TEXT NOT NULL,
  detail     TEXT,
  attempts   INTEGER NOT NULL DEFAULT 1,
  parked_at  INTEGER NOT NULL,
  PRIMARY KEY (table_name, row_id)
);
