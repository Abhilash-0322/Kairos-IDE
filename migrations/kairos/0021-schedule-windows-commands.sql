-- 0021-schedule-windows-commands: launch windows and command schedules (KAI-156 lane A).
-- docs/modules/m8-task-agent.md section 3.7; wire contract schedules.schema.json.
-- Tests: packages/domain/test/schedule-window.test.mjs, services/kairosd/test/schedule-window.test.mjs,
-- packages/storage/test/constraints.test.mjs.
-- Plain ADD COLUMN, every new column NULL or defaulted, so existing rows migrate in place with no
-- window and no command: they fire exactly as before.
--
-- schedules:
--   window_ms   launch only (a resume has expires_at): NULL (no window: a missed fire still fires whenever kairosd next runs), or
--               the window's length in ms (1 minute to 31 days). A fire later than fire_at + window_ms
--               is late. Stored as a length, so a repeating launch's window applies to each
--               occurrence and schedule.retime keeps it. The wire shows window_end = fire_at + window_ms.
--   on_late     NULL exactly when window_ms is NULL; else 'skip' (record a skipped run; a one-shot
--               fails, a repeat advances) or 'next_day' (one-shot only: move fire_at by whole local
--               days to the first occurrence whose window is open, stay pending, record the move).
-- schedule_runs:
--   is_command  1 for a command schedule's run (a launch with provider 'generic'), else 0.
--   session_id  command: the session the launch started, watched until it ends.
--   log_path    command: the script(1) log the session writes; its tail is read at exit.
--   exit_code, exit_signal  command: the session's exit (exit_json.exit_code, .signal), or NULL.
--   output_tail command: the log's last characters as plain text (at most 2,000).
--   ended_at    command: ms when kairosd saw the session end; NULL while it runs.

ALTER TABLE schedules ADD COLUMN window_ms INTEGER CHECK (window_ms IS NULL OR (action = 'launch' AND window_ms BETWEEN 60000 AND 2678400000));
ALTER TABLE schedules ADD COLUMN on_late TEXT CHECK ((on_late IS NULL) = (window_ms IS NULL) AND (on_late IS NULL OR on_late IN ('skip', 'next_day')));

ALTER TABLE schedule_runs ADD COLUMN is_command INTEGER NOT NULL DEFAULT 0 CHECK (is_command IN (0, 1));
ALTER TABLE schedule_runs ADD COLUMN session_id TEXT;
ALTER TABLE schedule_runs ADD COLUMN log_path TEXT;
ALTER TABLE schedule_runs ADD COLUMN exit_code INTEGER;
ALTER TABLE schedule_runs ADD COLUMN exit_signal TEXT;
ALTER TABLE schedule_runs ADD COLUMN output_tail TEXT CHECK (output_tail IS NULL OR length(output_tail) <= 2000);
ALTER TABLE schedule_runs ADD COLUMN ended_at INTEGER;
CREATE INDEX schedule_runs_running ON schedule_runs(session_id) WHERE is_command = 1 AND ended_at IS NULL;
