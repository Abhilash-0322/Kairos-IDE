// KAI-128 scaffold: the contract between the Schedule page (lane D1: SchedulePage.tsx and the
// timeline model in @kairos/domain/schedule) and its data and wiring (lane D2: api/schedule.ts,
// schedule/model.ts, App.tsx, the entry points, the new-task form, and the phone screen).
// Both lanes build against this file at once; change it only through the orchestrator.
//
// Wire shapes mirror packages/ksp/schema/ksp/v1/schedules.schema.json exactly (snake_case,
// times as RFC 3339 UTC strings). Report schedules and runs come from api/reports.ts.
import type { TimelineBuildInput } from "@kairos/domain/schedule";
import type { ReportRun, ReportSchedule } from "../api/reports.js";

export type ScheduleAction = "launch" | "resume";
export type ScheduleState = "pending" | "claimed" | "completed" | "failed" | "expired";
export type ScheduleRunOutcome = "completed" | "interrupted" | "failed" | "skipped";
export type ScheduleJobKind = "timer" | "interval" | "cron";

/** schedules.schema.json ScheduleTarget: the identity a resume must still own when it fires. */
export type ScheduleTarget = {
  agent_id: string;
  agent_title: string | null;
  session_id: string;
  runtime_epoch: number;
  provider_session_id: string | null;
  workspace_path: string | null;
};

/** schedules.schema.json Schedule. */
export type Schedule = {
  id: string;
  action: ScheduleAction;
  task_id: string;
  task_key: string;
  task_title: string;
  project_id: string;
  title: string;
  prompt: string;
  prompt_truncated: boolean;
  provider: string;
  provider_options: Record<string, unknown> | null;
  fire_at: string;
  repeat_every_ms: number | null;
  expires_at: string | null;
  target: ScheduleTarget | null;
  state: ScheduleState;
  last_fired_at: string | null;
  claimed_at: string | null;
  finished_at: string | null;
  outcome_detail: string | null;
  created_at: string;
  updated_at: string;
  revision: number;
  /** KAI-156: a launch window (absent from an older kairosd). */
  window_end?: string | null;
  on_late?: "skip" | "next_day" | null;
};

/** schedules.schema.json ScheduleRun: one past fire, kept 2 days. */
export type ScheduleRun = {
  id: string;
  schedule_id: string | null;
  action: ScheduleAction;
  kind: ScheduleJobKind;
  title: string;
  detail: string;
  task_id: string | null;
  task_key: string | null;
  project_id: string | null;
  agent_id: string | null;
  scheduled_at: string;
  recorded_at: string;
  outcome: ScheduleRunOutcome;
  /** KAI-156: a command run's session and exit (absent from an older kairosd). */
  command?: boolean;
  session_id?: string | null;
  exit_code?: number | null;
  signal?: string | null;
  output_tail?: string | null;
  ended_at?: string | null;
};

/** schedules.schema.json Build (KAI-246): a heavy build on this Mac, running or waiting. */
export type Build = TimelineBuildInput & { agent_id: string | null };

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: string; code: string };

/**
 * Everything the page draws. `unsupported` is true when kairosd answers that it does not know
 * schedule.list (a kairosd older than KAI-128): the page then shows a plain note and the report
 * schedules it can still read.
 */
export type ScheduleData = {
  loaded: boolean;
  error: string | null;
  unsupported: boolean;
  schedules: readonly Schedule[];
  runs: readonly ScheduleRun[];
  /** KAI-246: running first, then in queue order; absent from an older kairosd. */
  builds?: readonly Build[];
  reportSchedules: readonly ReportSchedule[];
  /** Report runs with trigger "scheduled" from the last 2 days. */
  reportRuns: readonly ReportRun[];
};

export type ScheduleActions = {
  reload(): void;
  /** schedule.retime: the schedule's new next fire, in Unix milliseconds. */
  retime(scheduleId: string, fireAtMs: number): Promise<Outcome<Schedule>>;
  /** schedule.cancel: removes a pending launch or resume. */
  cancel(scheduleId: string): Promise<Outcome<Schedule>>;
  /** report.schedule_set: a dragged report clip's new local time of day (and weekday, if weekly). */
  retimeReport(reportScheduleId: string, atMinute: number, weekday: number | null): Promise<Outcome<ReportSchedule>>;
};

/** Pending launches plus pending or claimed resumes: Focus Queue's scheduledJobCount. */
export function scheduledActionCount(schedules: readonly Schedule[]): number {
  return schedules.filter((s) => s.action === "launch" ? s.state === "pending" : s.state === "pending" || s.state === "claimed").length;
}

/** What SchedulePage receives. D2 mounts it from App.tsx; D1 implements it. */
export type SchedulePageProps = {
  data: ScheduleData;
  actions: ScheduleActions;
  projects: ReadonlyArray<{ id: string; name: string }>;
  /** The project the queue shows; null when none is selected. */
  selectedProjectId: string | null;
  /** Opens the task's lead agent or card, as the task map's "Open task" does. */
  openTask(taskId: string): void;
  close(): void;
};
