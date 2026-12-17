// KAI-128 lane 3: calendar math in an explicit IANA time zone, for the Schedule timeline
// (timeline.ts). Focus Queue's ScheduleTimeline.swift uses Foundation's Calendar with a time
// zone; this is the same set of operations on Unix milliseconds with Intl.DateTimeFormat and
// UTC offsets. Nothing here reads the process's local time through Date's local methods, so
// the viewer may pick a zone other than the Mac's.

const MINUTE = 60_000;
const DAY = 86_400_000;

export type WallClock = { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number };

/** The process's IANA zone, or "UTC" when Intl cannot say. */
export function processTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** True when Intl knows `zone`. */
export function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (f === undefined) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    formatters.set(zone, f);
  }
  return f;
}

/** The wall clock `ms` shows in `zone`. `weekday` is 0 (Sunday) to 6. */
export function wallClock(ms: number, zone: string): WallClock {
  const parts: Record<string, number> = {};
  for (const p of formatter(zone).formatToParts(new Date(ms))) if (p.type !== "literal") parts[p.type] = Number(p.value);
  const year = parts["year"] ?? 1970, month = parts["month"] ?? 1, day = parts["day"] ?? 1;
  return { year, month, day, hour: (parts["hour"] ?? 0) % 24, minute: parts["minute"] ?? 0, second: parts["second"] ?? 0, weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay() };
}

/** `zone`'s offset from UTC at `ms`, in milliseconds (New York in winter: −5 h). */
export function zoneOffset(ms: number, zone: string): number {
  const w = wallClock(ms, zone);
  const whole = Math.floor(ms / 1000) * 1000;
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - whole;
}

/**
 * The instant `zone`'s wall clock reads year-month-day hour:minute. An ambiguous time (the
 * repeated hour when DST ends) resolves to its first instant; a time that does not exist (the
 * hour skipped when DST starts) moves forward by the gap, as Foundation's Calendar does.
 */
export function zonedTime(year: number, month: number, day: number, hour: number, minute: number, zone: string): number {
  const t = Date.UTC(year, month - 1, day, hour, minute);
  const before = zoneOffset(t - DAY, zone), after = zoneOffset(t + DAY, zone);
  const matches = [...new Set([before, after])].map((offset) => t - offset).filter((at) => {
    const w = wallClock(at, zone);
    return w.year === year && w.month === month && w.day === day && w.hour === hour && w.minute === minute;
  }).sort((a, b) => a - b);
  return matches[0] ?? t - before;
}

/** The calendar day `offset` days after year-month-day. */
export function shiftDay(year: number, month: number, day: number, offset: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + offset));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** The instant the day containing `ms` starts in `zone`. */
export function startOfDay(ms: number, zone: string): number {
  const w = wallClock(ms, zone);
  return zonedTime(w.year, w.month, w.day, 0, 0, zone);
}

/** Foundation's `date(bySettingHour:minute:second: 0, of:)`: that time on `ms`'s day in `zone`. */
export function settingTime(ms: number, hour: number, minute: number, zone: string): number {
  const w = wallClock(ms, zone);
  return zonedTime(w.year, w.month, w.day, hour, minute, zone);
}

/** The instant the hour containing `ms` starts in `zone` (zones with half-hour offsets included). */
export function startOfHour(ms: number, zone: string): number {
  const w = wallClock(ms, zone);
  return Math.floor(ms / 1000) * 1000 - (w.minute * 60 + w.second) * 1000;
}

/** Minutes after local midnight, 0 to 1439. */
export function minuteOfDay(ms: number, zone: string): number {
  const w = wallClock(ms, zone);
  return w.hour * 60 + w.minute;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
export const weekdayShort = (weekday: number): string => DAYS[((weekday % 7) + 7) % 7]!;

/** "2:00 AM": the en-US short time, with a plain space before AM/PM. */
export function timeLabel(ms: number, zone: string): string {
  const w = wallClock(ms, zone);
  return `${w.hour % 12 === 0 ? 12 : w.hour % 12}:${String(w.minute).padStart(2, "0")} ${w.hour < 12 ? "AM" : "PM"}`;
}

/** "Thu, Dec 4": a ruler day mark (Foundation's weekday, abbreviated month, day). */
export function dayLabel(ms: number, zone: string): string {
  const w = wallClock(ms, zone);
  return `${weekdayShort(w.weekday)}, ${MONTHS[w.month - 1]} ${w.day}`;
}

/** The zone's short name at `ms` ("EST", "PDT"), or null where Intl only knows an offset ("GMT+1"). */
export function zoneAbbreviation(ms: number, zone: string): string | null {
  try {
    const part = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "short" }).formatToParts(new Date(ms)).find((p) => p.type === "timeZoneName");
    const name = part?.value ?? "";
    if (name === "" || name.startsWith("GMT")) return null;
    return name;
  } catch {
    return null;
  }
}

/** "UTC−5", "UTC+5:30", or "UTC" (with a true minus sign, as Focus Queue writes it). */
export function offsetLabel(ms: number, zone: string): string {
  const minutes = Math.round(zoneOffset(ms, zone) / MINUTE);
  if (minutes === 0) return "UTC";
  const sign = minutes < 0 ? "−" : "+";
  const hours = Math.floor(Math.abs(minutes) / 60), rest = Math.abs(minutes) % 60;
  return `UTC${sign}${hours}${rest === 0 ? "" : `:${String(rest).padStart(2, "0")}`}`;
}

/** The short name a clip shows after its time: the abbreviation, or the offset when there is none. */
export function zoneShortName(ms: number, zone: string): string {
  return zoneAbbreviation(ms, zone) ?? offsetLabel(ms, zone);
}
