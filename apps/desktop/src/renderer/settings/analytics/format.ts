// KAI-127 lane 3: Token analytics formatting and day keys, ported from Focus Queue's
// TokenAnalyticsView.swift (`compact`, `shortDay`) and AgentTranscriptUsage.swift (`TokenUsageDay`).
// Days follow the Mac's time zone, passed explicitly so tests are deterministic.

/** Focus Queue's range picker: 1 day means today. */
export const RANGE_OPTIONS = [1, 7, 14, 30] as const;
export type RangeDays = (typeof RANGE_OPTIONS)[number];
export const DEFAULT_RANGE: RangeDays = 14;
export const MAX_RANGE: RangeDays = 30;

export const isRangeDays = (value: unknown): value is RangeDays => (RANGE_OPTIONS as readonly unknown[]).includes(value);

/** Abbreviates token counts: 950, 48K, 1.2M, 3.4B (Focus Queue's `compact`). */
export function compact(value: number): string {
  const n = Math.round(value);
  const a = Math.abs(n);
  if (a >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (a >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (a >= 10_000) return `${(n / 1_000).toFixed(0)}K`;
  if (a >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toLocaleString("en-US");
}

/** The Mac's IANA time zone, as the renderer sees it. */
export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (f === undefined) {
    f = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    formatters.set(timeZone, f);
  }
  return f;
}

function wallClock(ms: number, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(new Date(ms))) if (p.type !== "literal") parts[p.type] = Number(p.value);
  return { year: parts["year"] ?? 1970, month: parts["month"] ?? 1, day: parts["day"] ?? 1, hour: (parts["hour"] ?? 0) % 24, minute: parts["minute"] ?? 0, second: parts["second"] ?? 0 };
}

const pad = (n: number, width = 2): string => String(n).padStart(width, "0");
const keyOf = (year: number, month: number, day: number): string => `${pad(year, 4)}-${pad(month)}-${pad(day)}`;

/** The calendar day (`YYYY-MM-DD`) an instant falls on in `timeZone`. */
export function dayKey(ms: number, timeZone: string): string {
  const w = wallClock(ms, timeZone);
  return keyOf(w.year, w.month, w.day);
}

function parseKey(key: string): { year: number; month: number; day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  return m === null ? null : { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}

/** The day key `offset` calendar days after `key` (negative goes back). */
export function addDays(key: string, offset: number): string {
  const p = parseKey(key);
  if (p === null) return key;
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day + offset));
  return keyOf(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

/** The last `count` day keys, oldest first, ending today (Focus Queue's `TokenUsageDay.recent`). */
export function recentDays(count: number, now: number, timeZone: string): string[] {
  if (count <= 0) return [];
  const today = dayKey(now, timeZone);
  return Array.from({ length: count }, (_, i) => addDays(today, i - count + 1));
}

/** The instant a day starts (local midnight) in `timeZone`, in Unix ms. Handles DST shifts. */
export function dayStart(key: string, timeZone: string): number {
  const p = parseKey(key);
  if (p === null) return Number.NaN;
  const target = Date.UTC(p.year, p.month - 1, p.day);
  // Two passes: the zone's offset at a first guess, then at the corrected instant. Where DST
  // starts at midnight (America/Santiago), local midnight does not exist and the two passes give
  // different instants; the day starts at the earliest one that falls on the day itself.
  const offset = (at: number): number => {
    const w = wallClock(at, timeZone);
    return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - at;
  };
  const first = target - offset(target);
  const second = target - offset(first);
  const onDay = [first, second].filter((at) => dayKey(at, timeZone) === key).sort((a, b) => a - b);
  return onDay[0] ?? second;
}

/** "2026-12-03" reads as "12/3" (Focus Queue's `shortDay`). */
export function shortDay(key: string): string {
  const p = parseKey(key);
  return p === null ? key : `${p.month}/${p.day}`;
}

/** Underscores read as spaces in component labels. */
export const componentLabel = (key: string): string => key.replaceAll("_", " ");

/** About `target` round axis ticks from 0 up to at least `max` (steps of 1, 2, 2.5, or 5 × 10ⁿ). */
export function axisTicks(max: number, target = 4): number[] {
  if (!(max > 0)) return [0];
  const raw = max / target;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  // Token counts are whole numbers, so a step is never below 1.
  const step = Math.max(1, ([1, 2, 2.5, 5, 10].find((m) => m * magnitude >= raw) ?? 10) * magnitude);
  const ticks: number[] = [];
  for (let v = 0; v < max + step * 0.999; v += step) ticks.push(Math.round(v));
  return ticks;
}

/** Where each stacked segment starts: the running sum of the values before it. */
export function stackStarts(values: readonly number[]): number[] {
  const starts: number[] = [];
  let sum = 0;
  for (const v of values) {
    starts.push(sum);
    sum += Math.max(0, v);
  }
  return starts;
}
