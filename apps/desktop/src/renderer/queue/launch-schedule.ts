// KAI-128 lane 4: New Task's Start and Repeat fields (Focus Queue TaskCreatorView.swift
// `launchSchedule`, LaunchScheduler.swift LaunchScheduleUnit and LaunchScheduleMath). Pure, so the
// rules are tested without the sheet.
import { kspTime, type LaunchInput } from "../api/schedule.js";

export type RepeatUnit = "minutes" | "hours" | "days";
export const REPEAT_UNITS: readonly RepeatUnit[] = ["minutes", "hours", "days"];
const UNIT_MS: Readonly<Record<RepeatUnit, number>> = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 };

/** Focus Queue's Stepper range for "Every N". */
export const REPEAT_AMOUNT_MAX = 999;
/** schedules.schema.json RepeatEveryMs: at least one minute, at most 31 days. */
export const REPEAT_MS_MIN = 60_000;
export const REPEAT_MS_MAX = 31 * 86_400_000;
/** schedules.schema.json ScheduleTitle and SchedulePrompt. */
export const SCHEDULE_TITLE_MAX = 120;
export const SCHEDULE_PROMPT_MAX = 20_000;

/** "minute" or "minutes", as LaunchScheduleUnit.label does. */
export const unitLabel = (unit: RepeatUnit, amount: number): string => (amount === 1 ? unit.slice(0, -1) : unit);

/** LaunchScheduleMath.repeatInterval: max(1, amount) units, in milliseconds. */
export const repeatIntervalMs = (amount: number, unit: RepeatUnit): number => Math.max(1, Math.floor(amount)) * UNIT_MS[unit];

export type LaunchTiming = { fireAtMs: number; repeatEveryMs: number | null };

/**
 * Focus Queue's rule: a start time in the future schedules a one-shot; Repeat makes the start the
 * anchor of a series whose first fire is that time, or one interval out when the start is now (or
 * past). Otherwise null: the agent launches now, as before.
 */
export function launchSchedule(startMs: number, nowMs: number, repeat: { amount: number; unit: RepeatUnit } | null): LaunchTiming | null {
  const delay = startMs - nowMs;
  if (repeat !== null) {
    const interval = repeatIntervalMs(repeat.amount, repeat.unit);
    return { fireAtMs: delay > 0 ? startMs : nowMs + interval, repeatEveryMs: interval };
  }
  return delay > 0 ? { fireAtMs: startMs, repeatEveryMs: null } : null;
}

/** Why kairosd would refuse this timing or prompt, in the sheet's words; null when it is fine. */
export function scheduleProblem(timing: LaunchTiming, prompt: string): string | null {
  if (timing.repeatEveryMs !== null && timing.repeatEveryMs > REPEAT_MS_MAX) return "Repeat at most every 31 days.";
  if (timing.repeatEveryMs !== null && timing.repeatEveryMs < REPEAT_MS_MIN) return "Repeat at least every minute.";
  if (prompt.trim().length > SCHEDULE_PROMPT_MAX) return `A scheduled prompt holds at most ${SCHEDULE_PROMPT_MAX.toLocaleString("en-US")} characters.`;
  return null;
}

/** The schedule's title: the task's title (Focus Queue uses ticket.title), else "Agent launch". */
export function scheduleTitle(taskTitle: string | null | undefined): string {
  const title = (taskTitle ?? "").replace(/\s+/g, " ").trim();
  if (title === "") return "Agent launch";
  return title.length <= SCHEDULE_TITLE_MAX ? title : `${title.slice(0, SCHEDULE_TITLE_MAX - 1).trimEnd()}…`;
}

/**
 * schedule.add's launch input. provider and provider_options come from the same launch plan the
 * sheet's session.create uses (launch-options.ts profilePlan), minus placement. The sheet builds that
 * plan with no prompt; `start_args` is dropped here as well, because the prompt never rides in
 * provider_options (kairosd refuses it there and adds the prompt when the launch fires), so the agent
 * starts with it, as Focus Queue's scheduled launches do.
 */
export function launchInput(taskId: string, taskTitle: string | null | undefined, prompt: string, timing: LaunchTiming, plan: { provider: string; options: Record<string, unknown> }): LaunchInput {
  const { start_args: _addedAtFire, ...options } = plan.options;
  return {
    task_id: taskId,
    title: scheduleTitle(taskTitle),
    prompt: prompt.trim(),
    fire_at: kspTime(timing.fireAtMs),
    repeat_every_ms: timing.repeatEveryMs,
    provider: plan.provider,
    provider_options: options,
  };
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** A local time as `<input type="datetime-local">` writes it: "2026-12-04T02:00". */
export function localInputValue(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Reads a datetime-local value as local time; null when it is not one. */
export function parseLocalInput(value: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (m === null) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0));
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}
