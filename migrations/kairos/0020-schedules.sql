-- 0020-schedules: scheduled agent actions and their run history (KAI-128, Focus Queue's
-- LaunchScheduler, ScheduledAgentResume and ScheduleRunHistory, ported).
-- Numbered at merge in landing order; renumber if another lane lands 0020 first.
-- docs/modules/m8-task-agent.md section 3.7; wire contract schedules.schema.json (M4, Schedules).
-- Tests: packages/domain/test/schedule-rules.test.mjs, services/kairosd/test/schedule*.test.mjs,
-- packages/storage/test/constraints.test.mjs.
-- IDs are lowercase UUIDv7 TEXT; times are INTEGER Unix milliseconds, UTC (M5 section 4.1);
-- every FK is RESTRICT. kairosd's schedule service is the only writer.
--
-- schedules: one row per scheduled action.
--   action          'launch' (a new agent on task_id) or 'resume' (one prompt to agent_id's live session).
--   title, prompt   the label and the prompt text (prompt at most 20,000 characters, the wire limit).
--   provider        launch: the adapter session.create gets. resume: the pinned agent's provider.
--   provider_options_json  launch: the adapter options as JSON (the prompt is added at fire time). resume: NULL.
--   fire_at         ms; the next fire. A repeating launch moves it forward after each fire.
--   repeat_every_ms launch: NULL for a one-shot, else the interval in ms (1 minute to 31 days).
--                   The series stays anchored: the next fire is fire_at + k * interval, smallest k after now.
--   expires_at      resume: ms, the latest delivery time (>= fire_at). launch: NULL.
--   agent_id, session_id, runtime_epoch, runtime_id, provider_session_id, workspace_path
--                   resume: the target copied from the agent's live session at add time. launch: NULL.
--                   (agent_id, task_id) references agents(id, task_id), as sessions does, so the agent
--                   is on this task; session_id references sessions(id), which a resume keeps. Epoch,
--                   runtime_id (replaced in place on every resume, so never an FK), provider session,
--                   and workspace path are plain values compared at fire time.
--   state           pending -> claimed -> completed | failed, or pending -> expired (resume);
--                   pending -> completed | failed, or back to pending with the next fire_at (launch).
--                   claimed with no finish means delivery is unknown; it never retries.
--   last_fired_at, claimed_at, finished_at  ms, or NULL.
--   outcome_detail  at most 500 characters; Focus Queue's detail texts.
--   revision        bumped on every write; schedule.cancel and schedule.retime may check it.
-- schedule_runs: one row per fire, kept 2 days (at most 300). schedule_id has no FK: cancelling a
--   pending schedule deletes its row, and pruning drops terminal schedules before their runs.
--   kind            'timer' (one-shot launch or resume), 'interval' (repeating launch), 'cron' (reserved).
--   outcome         completed | interrupted | failed | skipped. A fire records 'interrupted'
--                   first ("will not retry") and its finish updates it, so a crash in between
--                   leaves Focus Queue's interrupted entry.
--   scheduled_at    the fire time this run answers; recorded_at when it was recorded or finished.
--   command_id      launch: the session.create command_id minted in the transaction that records the
--                   run, so a crash before the outcome re-drives the same launch (the launch pipeline
--                   replays or joins it) and never starts a second agent. NULL for a resume.
--   launch_json     launch: the exact session.create body sent with command_id, for that re-drive.

CREATE TABLE schedules (
  id                    TEXT PRIMARY KEY,
  action                TEXT NOT NULL CHECK (action IN ('launch','resume')),
  task_id               TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  title                 TEXT NOT NULL CHECK (length(trim(title)) > 0 AND length(title) <= 120),
  prompt                TEXT NOT NULL CHECK (length(trim(prompt)) > 0 AND length(prompt) <= 20000),
  provider              TEXT NOT NULL CHECK (length(provider) BETWEEN 1 AND 64),
  provider_options_json TEXT CHECK (provider_options_json IS NULL OR json_valid(provider_options_json)),
  fire_at               INTEGER NOT NULL,
  repeat_every_ms       INTEGER CHECK (repeat_every_ms IS NULL OR repeat_every_ms BETWEEN 60000 AND 2678400000),
  expires_at            INTEGER,
  agent_id              TEXT,
  session_id            TEXT REFERENCES sessions(id) ON DELETE RESTRICT,
  runtime_epoch         INTEGER CHECK (runtime_epoch IS NULL OR runtime_epoch >= 0),
  runtime_id            TEXT,
  provider_session_id   TEXT,
  workspace_path        TEXT,
  state                 TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','claimed','completed','failed','expired')),
  last_fired_at         INTEGER,
  claimed_at            INTEGER,
  finished_at           INTEGER,
  outcome_detail        TEXT CHECK (outcome_detail IS NULL OR length(outcome_detail) <= 500),
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  revision              INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (agent_id, task_id) REFERENCES agents(id, task_id) ON DELETE RESTRICT,
  CHECK (action <> 'launch' OR (provider_options_json IS NOT NULL AND expires_at IS NULL AND agent_id IS NULL
         AND session_id IS NULL AND runtime_epoch IS NULL AND runtime_id IS NULL AND provider_session_id IS NULL AND workspace_path IS NULL
         AND claimed_at IS NULL AND state IN ('pending','completed','failed'))),
  CHECK (action <> 'resume' OR (provider_options_json IS NULL AND repeat_every_ms IS NULL AND expires_at IS NOT NULL
         AND agent_id IS NOT NULL AND session_id IS NOT NULL AND runtime_epoch IS NOT NULL AND runtime_id IS NOT NULL)),
  CHECK (expires_at IS NULL OR expires_at >= fire_at),
  CHECK ((state = 'claimed') <= (claimed_at IS NOT NULL)),
  CHECK ((state IN ('completed','failed','expired')) = (finished_at IS NOT NULL))
);
CREATE INDEX schedules_due ON schedules(fire_at) WHERE state = 'pending';
CREATE INDEX schedules_task ON schedules(task_id);

CREATE TABLE schedule_runs (
  id            TEXT PRIMARY KEY,
  schedule_id   TEXT,
  action        TEXT NOT NULL CHECK (action IN ('launch','resume')),
  kind          TEXT NOT NULL CHECK (kind IN ('timer','interval','cron')),
  title         TEXT NOT NULL,
  detail        TEXT NOT NULL DEFAULT '' CHECK (length(detail) <= 500),
  task_id       TEXT,
  agent_id      TEXT,
  scheduled_at  INTEGER NOT NULL,
  recorded_at   INTEGER NOT NULL,
  outcome       TEXT NOT NULL CHECK (outcome IN ('completed','interrupted','failed','skipped')),
  command_id    TEXT,
  launch_json   TEXT CHECK (launch_json IS NULL OR json_valid(launch_json)),
  CHECK ((command_id IS NULL) = (launch_json IS NULL))
);
CREATE INDEX schedule_runs_recorded ON schedule_runs(recorded_at);
CREATE INDEX schedule_runs_schedule ON schedule_runs(schedule_id);
