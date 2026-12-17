// KAI-128 lane 2: the `kairos schedule` flags, turned into times (Focus Queue: scheduleFireDate(at:now:calendar:)
// and the --in/--every/--latest-at/--grace-minutes arithmetic in FocusQueueSession/main.swift). Pure: the
// caller passes `now` (ms) and an IANA time zone, so DST cases test without touching the machine clock.

import { processTimeZone } from "./timeline-calendar.js";

const MINUTE_MS = 60_000;

// ---- zone arithmetic (no dependencies: Intl only) ---------------------------------------------

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (f === undefined) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    formatters.set(zone, f);
  }
  return f;
}

type Wall = { year: number; month: number; day: number; hour: number; minute: number };

/** The wall-clock fields of an instant in `zone`. */
function wallOf(ms: number, zone: string): Wall & { second: number } {
  const parts: Record<string, number> = {};
  for (const p of formatterFor(zone).formatToParts(new Date(ms))) if (p.type !== "literal") parts[p.type] = Number(p.value);
  return { year: parts["year"]!, month: parts["month"]!, day: parts["day"]!, hour: parts["hour"]! % 24, minute: parts["minute"]!, second: parts["second"]! };
}

/** `zone`'s offset from UTC at an instant, in ms (east is positive). */
function offsetAt(ms: number, zone: string): number {
  const w = wallOf(ms, zone);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - Math.floor(ms / 1000) * 1000;
}

/**
 * The instant a wall-clock time names in `zone`, resolved as Foundation does:
 * - a time inside the spring gap does not exist, so it moves forward by the gap (02:30 becomes 03:30);
 * - a time in the fall overlap happens twice, so it takes the first occurrence.
 */
export function zonedInstant(wall: Wall, zone: string): number {
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  const before = offsetAt(asUtc - 86_400_000, zone);
  const after = offsetAt(asUtc + 86_400_000, zone);
  const valid = [before, after].filter((o, i, all) => all.indexOf(o) === i).map((o) => asUtc - o).filter((t) => offsetAt(t, zone) === asUtc - t);
  if (valid.length > 0) return Math.min(...valid);
  return asUtc - before;
}

// ---- --at parsing -----------------------------------------------------------------------------

const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/;
const TIME_ONLY = /^(\d{1,2}):(\d{2})$/;
const ISO_WITH_OFFSET = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

const validDate = (y: number, m: number, d: number): boolean => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};
const validTime = (h: number, mi: number): boolean => h >= 0 && h <= 23 && mi >= 0 && mi <= 59;

/** The instant `text` names, whether or not it is in the future; null when it is in none of the formats. */
function parseInstant(text: string, now: number, zone: string): number | null {
  const trimmed = text.trim();
  const dt = DATE_TIME.exec(trimmed);
  if (dt !== null) {
    const [y, mo, d, h, mi] = [Number(dt[1]), Number(dt[2]), Number(dt[3]), Number(dt[4]), Number(dt[5])];
    return validDate(y, mo, d) && validTime(h, mi) ? zonedInstant({ year: y, month: mo, day: d, hour: h, minute: mi }, zone) : null;
  }
  const t = TIME_ONLY.exec(trimmed);
  if (t !== null) {
    const [h, mi] = [Number(t[1]), Number(t[2])];
    if (!validTime(h, mi)) return null;
    const today = wallOf(now, zone);
    const at = zonedInstant({ year: today.year, month: today.month, day: today.day, hour: h, minute: mi }, zone);
    if (at > now) return at;
    // Tomorrow: a calendar day later at the same wall time, not 24 hours later (DST).
    const next = new Date(Date.UTC(today.year, today.month - 1, today.day + 1));
    return zonedInstant({ year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate(), hour: h, minute: mi }, zone);
  }
  const iso = ISO_WITH_OFFSET.exec(trimmed);
  if (iso !== null) {
    const [y, mo, d, h, mi, s] = [Number(iso[1]), Number(iso[2]), Number(iso[3]), Number(iso[4]), Number(iso[5]), Number(iso[6] ?? 0)];
    if (!validDate(y, mo, d) || !validTime(h, mi) || s > 59) return null;
    const ms = Date.parse(trimmed.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

/**
 * Parses an `--at` value: `HH:mm` (today, or tomorrow once that time has passed), `yyyy-MM-dd HH:mm` or
 * `yyyy-MM-ddTHH:mm` (local), or ISO 8601 with an offset or Z. Returns the fire time in ms, or null when the
 * text is in none of these formats or is not in the future.
 */
export function scheduleFireDate(text: string, now: number, zone: string = processTimeZone()): number | null {
  const at = parseInstant(text, now, zone);
  return at !== null && at > now ? at : null;
}

// ---- the flags --------------------------------------------------------------------------------

/** The `kairos schedule add` flags, as typed (strings), plus which of the launch-only flags are present. */
export type ScheduleFlags = {
  in?: string | undefined;
  at?: string | undefined;
  every?: string | undefined;
  latestAt?: string | undefined;
  graceMinutes?: string | undefined;
  /** --resume-agent was given. */
  resume: boolean;
  /** --provider was given. */
  provider: boolean;
};

export type ScheduleTimes = { fire_at_ms: number; repeat_every_ms: number | null; expires_at_ms: number | null };

/** A flag value the command refuses; the message is what the command prints. */
export class ScheduleFlagError extends Error {}

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function minutes(flag: string, raw: string): number {
  const n = NUMBER.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isFinite(n) || n <= 0) throw new ScheduleFlagError(`${flag} must be a number of minutes greater than 0.`);
  return n;
}

/**
 * Applies Focus Queue's validations to a `schedule add` request and returns its times (ms since the epoch).
 * Throws ScheduleFlagError with the message to print.
 */
export function scheduleTimes(flags: ScheduleFlags, now: number, zone: string = processTimeZone()): ScheduleTimes {
  const delay = flags.in === undefined ? undefined : minutes("--in", flags.in);
  const every = flags.every === undefined ? undefined : minutes("--every", flags.every);
  const grace = flags.graceMinutes === undefined ? undefined : minutes("--grace-minutes", flags.graceMinutes);
  if ((delay === undefined) === (flags.at === undefined)) throw new ScheduleFlagError("Give exactly one of --in and --at.");
  let fire: number;
  if (delay !== undefined) {
    fire = Math.round(now + delay * MINUTE_MS);
  } else {
    const parsed = parseInstant(flags.at!, now, zone);
    if (parsed === null) throw new ScheduleFlagError(`The fire time must be HH:mm, yyyy-MM-dd HH:mm, or ISO 8601, not ${flags.at}.`);
    fire = parsed;
  }
  if (!(fire > now)) throw new ScheduleFlagError(`The fire time must be in the future, not ${flags.at ?? "now"}.`);
  if (flags.resume) {
    if (every !== undefined || flags.provider || (flags.latestAt === undefined) === (grace === undefined)) {
      throw new ScheduleFlagError("Existing-agent resumes are one-shot and require exactly one of --latest-at or --grace-minutes; their provider is pinned automatically.");
    }
    let expires: number;
    if (grace !== undefined) {
      expires = Math.round(fire + grace * MINUTE_MS);
    } else {
      const latest = scheduleFireDate(flags.latestAt!, now, zone);
      if (latest === null) throw new ScheduleFlagError("The latest delivery time must be a future HH:mm, local date/time, or ISO 8601 value.");
      expires = latest;
    }
    if (expires < fire) throw new ScheduleFlagError("The latest delivery time must be at or after the scheduled fire time.");
    return { fire_at_ms: fire, repeat_every_ms: null, expires_at_ms: expires };
  }
  if (flags.latestAt !== undefined || grace !== undefined) throw new ScheduleFlagError("--latest-at and --grace-minutes require --resume-agent.");
  return { fire_at_ms: fire, repeat_every_ms: every === undefined ? null : Math.round(every * MINUTE_MS), expires_at_ms: null };
}

/** `schedule retime`'s one time flag, the same two ways as add: --in or --at. */
export function retimeFireAt(flags: { in?: string | undefined; at?: string | undefined }, now: number, zone: string = processTimeZone()): number {
  return scheduleTimes({ ...flags, resume: false, provider: false }, now, zone).fire_at_ms;
}

// ---- KAI-156 lane A: launch windows -------------------------------------------------------------

/**
 * Parses a `--window-end` value against the fire time it closes: the same formats as `--at`, but an
 * `HH:mm` names the first such wall-clock time at or after `fireAt` (so `--at 02:30 --window-end 03:00`
 * is half an hour, and `--at 23:30 --window-end 00:30` crosses midnight). Answers the end in ms, or null
 * when the text is in none of the formats. The caller checks the window's length.
 */
export function windowEndAt(text: string, fireAt: number, zone: string = processTimeZone()): number | null {
  const t = TIME_ONLY.exec(text.trim());
  if (t !== null) {
    const [h, mi] = [Number(t[1]), Number(t[2])];
    if (!validTime(h, mi)) return null;
    const day = wallOf(fireAt, zone);
    const same = zonedInstant({ year: day.year, month: day.month, day: day.day, hour: h, minute: mi }, zone);
    return same >= fireAt ? same : addLocalDays(same, 1, zone);
  }
  return parseInstant(text, fireAt, zone);
}

/** The same wall-clock time `days` calendar days later in `zone` (not days × 24 hours, so DST keeps the local time). */
export function addLocalDays(ms: number, days: number, zone: string = processTimeZone()): number {
  const w = wallOf(ms, zone);
  const d = new Date(Date.UTC(w.year, w.month - 1, w.day + days));
  return zonedInstant({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: w.hour, minute: w.minute }, zone) + w.second * 1000 + (ms % 1000 + 1000) % 1000;
}

/** "2026-12-07 03:12 EST": a time as kairosd's run details name it, in `zone`. */
export function localStamp(ms: number, zone: string = processTimeZone()): string {
  const w = wallOf(ms, zone);
  const name = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "short" }).formatToParts(new Date(ms)).find((p) => p.type === "timeZoneName")?.value ?? zone;
  const two = (n: number) => String(n).padStart(2, "0");
  return `${w.year}-${two(w.month)}-${two(w.day)} ${two(w.hour)}:${two(w.minute)} ${name}`;
}
