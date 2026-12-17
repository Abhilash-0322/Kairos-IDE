// KAI-128 lane 4: the phone Schedule screen's list, pure so node:test covers it. The desktop page
// draws Focus Queue's wide timeline (ScheduleTimelineView.swift); a phone has no room for lanes and
// a ruler, so it lists the same jobs and past runs by day. The labels, kinds, outcomes, and colors
// are Focus Queue's (fq-schedule-spec.md sections 2 and 3).
// Until lane 3's @kairos/domain/schedule (occurrences, historyRuns, intervalDescription, clipTime)
// lands, these minimal local formatters stand in; integration swaps them.
import { joinDisplayParts } from "@kairos/domain/format-status";
import { buildJobs, buildStateText, buildTimesText, processTimeZone } from "@kairos/domain/schedule";
import { REPORT_KIND_INFO, type ReportRun, type ReportSchedule } from "../api/reports.js";
import type { Schedule, ScheduleData, ScheduleJobKind, ScheduleRunOutcome } from "../schedule/contract.js";

export const KIND_INFO: Readonly<Record<ScheduleJobKind, { label: string; explanation: string; color: string }>> = {
  timer: { label: "Timer", explanation: "Runs once", color: "rgb(46, 125, 245)" },
  interval: { label: "Repeat", explanation: "Repeats every interval", color: "rgb(138, 92, 245)" },
  cron: { label: "Cron", explanation: "Runs on a daily or weekly clock", color: "rgb(232, 130, 59)" },
};

export const OUTCOME_INFO: Readonly<Record<ScheduleRunOutcome, { label: string; explanation: string; color: string }>> = {
  completed: { label: "Completed", explanation: "Ran as scheduled", color: "rgb(64, 191, 107)" },
  interrupted: { label: "Interrupted", explanation: "Started but cut short", color: "rgb(158, 158, 168)" },
  failed: { label: "Failed", explanation: "Ran into an error", color: "rgb(237, 77, 66)" },
  skipped: { label: "Skipped", explanation: "Did not run", color: "rgb(237, 184, 51)" },
};

export const RESUME_ACTION_LABEL = "Resume existing agent";
const HISTORY_MS = 2 * 86_400_000;

export type UpcomingItem = {
  id: string;
  atMs: number;
  kind: ScheduleJobKind;
  title: string;
  taskKey: string | null;
  /** A launch or resume that can still be cancelled; null for a report schedule. */
  schedule: Schedule | null;
  report: ReportSchedule | null;
};

export type PastItem = {
  id: string;
  atMs: number;
  kind: ScheduleJobKind;
  title: string;
  taskKey: string | null;
  outcome: ScheduleRunOutcome;
  detail: string;
  resume: boolean;
};

export type DayGroup<T> = { label: string; items: T[] };

/** "every day", "every 2 days", "every hour", "every 6 hours", "every minute", "every 90 minutes". */
export function intervalText(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const unit = (n: number, one: string) => (n === 1 ? `every ${one}` : `every ${n} ${one}s`);
  if (minutes % 1440 === 0) return unit(minutes / 1440, "day");
  if (minutes % 60 === 0) return unit(minutes / 60, "hour");
  return unit(minutes, "minute");
}

const pad = (n: number): string => String(n).padStart(2, "0");
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** Focus Queue's clip time, in this device's zone: "2:00 AM". */
export function timeText(ms: number): string {
  const d = new Date(ms);
  const h = d.getHours();
  return `${h % 12 === 0 ? 12 : h % 12}:${pad(d.getMinutes())} ${h < 12 ? "AM" : "PM"}`;
}

const dayStart = (ms: number): number => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
/** Whole calendar days from now's day to ms's day (DST-safe: it compares calendar dates). */
function dayOffset(ms: number, nowMs: number): number {
  const a = new Date(dayStart(nowMs));
  const b = new Date(dayStart(ms));
  return Math.round((Date.UTC(b.getFullYear(), b.getMonth(), b.getDate()) - Date.UTC(a.getFullYear(), a.getMonth(), a.getDate())) / 86_400_000);
}

/** "Today", "Tomorrow", "Yesterday", or "Thu, Dec 5". */
export function dayLabel(ms: number, nowMs: number): string {
  const offset = dayOffset(ms, nowMs);
  if (offset === 0) return "Today";
  if (offset === 1) return "Tomorrow";
  if (offset === -1) return "Yesterday";
  const d = new Date(ms);
  return `${DAYS[d.getDay()]}, ${MONTHS[d.getMonth()]} ${d.getDate()}`;
}

export function groupByDay<T extends { atMs: number }>(items: readonly T[], nowMs: number): DayGroup<T>[] {
  const groups: DayGroup<T>[] = [];
  for (const item of items) {
    const label = dayLabel(item.atMs, nowMs);
    const last = groups[groups.length - 1];
    if (last !== undefined && last.label === label) last.items.push(item);
    else groups.push({ label, items: [item] });
  }
  return groups;
}

/** A report schedule's title, as the timeline names it: "Daily activity report". */
export function reportScheduleTitle(schedule: Pick<ReportSchedule, "kind" | "cadence">): string {
  const kind = REPORT_KIND_INFO[schedule.kind]?.title ?? `${schedule.kind} report`;
  return `${schedule.cadence === "weekly" ? "Weekly" : "Daily"} ${kind.charAt(0).toLowerCase()}${kind.slice(1)}`;
}

/** Pending launches, pending or claimed resumes, and enabled report schedules, soonest first. */
export function upcomingItems(data: Pick<ScheduleData, "schedules" | "reportSchedules">): UpcomingItem[] {
  const items: UpcomingItem[] = [];
  for (const s of data.schedules) {
    const live = s.action === "launch" ? s.state === "pending" : s.state === "pending" || s.state === "claimed";
    const at = Date.parse(s.fire_at);
    if (!live || !Number.isFinite(at)) continue;
    items.push({ id: s.id, atMs: at, kind: s.repeat_every_ms !== null ? "interval" : "timer", title: s.title, taskKey: s.task_key, schedule: s, report: null });
  }
  for (const r of data.reportSchedules) {
    const at = Date.parse(r.next_run_at);
    if (!r.enabled || !Number.isFinite(at)) continue;
    items.push({ id: `report-${r.id}`, atMs: at, kind: "cron", title: reportScheduleTitle(r), taskKey: null, schedule: null, report: r });
  }
  return items.sort((a, b) => a.atMs - b.atMs || (a.id < b.id ? -1 : 1));
}

const REPORT_OUTCOMES: Partial<Record<ReportRun["phase"], ScheduleRunOutcome>> = { completed: "completed", failed: "failed", interrupted: "interrupted" };

/** Schedule runs and finished scheduled report runs from the last 2 days, newest first. */
export function pastItems(data: Pick<ScheduleData, "runs" | "reportRuns">, nowMs: number): PastItem[] {
  const items: PastItem[] = [];
  for (const run of data.runs) {
    const at = Date.parse(run.scheduled_at);
    const recorded = Date.parse(run.recorded_at);
    if (!Number.isFinite(at) || (Number.isFinite(recorded) && recorded < nowMs - HISTORY_MS)) continue;
    items.push({ id: run.id, atMs: at, kind: run.kind, title: run.title, taskKey: run.task_key, outcome: run.outcome, detail: run.detail, resume: run.action === "resume" });
  }
  for (const run of data.reportRuns) {
    const outcome = REPORT_OUTCOMES[run.phase];
    const at = Date.parse(run.started_at);
    if (outcome === undefined || run.trigger !== "scheduled" || !Number.isFinite(at)) continue;
    const title = REPORT_KIND_INFO[run.kind]?.title ?? run.kind;
    items.push({ id: `report-run-${run.id}`, atMs: at, kind: "cron", title, taskKey: null, outcome, detail: run.error ?? run.message, resume: false });
  }
  return items.sort((a, b) => b.atMs - a.atMs || (a.id < b.id ? 1 : -1));
}

/** The details sheet's "Repeats" line, or null for a one-shot. */
export function repeatsText(item: UpcomingItem): string | null {
  if (item.schedule?.repeat_every_ms != null) return intervalText(item.schedule.repeat_every_ms);
  if (item.report !== null) {
    const at = new Date(2000, 0, 1, Math.floor(item.report.at_minute / 60), item.report.at_minute % 60).getTime();
    const weekday = item.report.weekday;
    return item.report.cadence === "weekly" && weekday !== null ? `weekly on ${["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][weekday] ?? "?"} at ${timeText(at)}` : `daily at ${timeText(at)}`;
  }
  return null;
}

/** The resume's target, as Focus Queue labels it: "<agent> · <Provider> · session <id>". */
export function targetText(schedule: Schedule): string | null {
  const t = schedule.target;
  if (t === null) return null;
  const provider = schedule.provider.charAt(0).toUpperCase() + schedule.provider.slice(1);
  // M20-C14: separators come from the shared joinDisplayParts.
  return joinDisplayParts([t.agent_title ?? t.agent_id.slice(0, 8), provider, `session ${(t.provider_session_id ?? t.session_id).slice(0, 8)}`]);
}

/** KAI-246: one heavy build as a phone row, with the Mac timeline's words. */
export type BuildItem = { id: string; title: string; state: string; running: boolean; who: string; when: string; taskKey: string | null; why: string };

export function buildItems(data: Pick<ScheduleData, "builds">, nowMs: number, zone = processTimeZone()): BuildItem[] {
  return buildJobs(data.builds ?? [], nowMs).map((job) => ({
    id: job.id, title: job.title, state: buildStateText(job.build!), running: job.build!.state === "running", who: job.build!.who,
    when: buildTimesText(job, job.anchor, zone), taskKey: job.taskKey, why: job.detail,
  }));
}
