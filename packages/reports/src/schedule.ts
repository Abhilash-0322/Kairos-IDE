// M11 section 5: local-time schedules. Times use the process's local time zone, as Focus
// Queue's daily report does; a run time that a DST change skips moves forward with Date's own
// normalization.
import type { Cadence, ReportPeriod } from "./types.js";

export interface ScheduleTiming {
  cadence: Cadence;
  at_minute: number;
  weekday: number | null;
}

/** The first local run time strictly after `after`. */
export function nextRunAt(s: ScheduleTiming, after: number): number {
  const d = new Date(after);
  for (let i = 0; i <= 8; i++) {
    const c = new Date(d.getFullYear(), d.getMonth(), d.getDate() + i, Math.floor(s.at_minute / 60), s.at_minute % 60, 0, 0);
    if (c.getTime() > after && (s.cadence === "daily" || c.getDay() === s.weekday)) return c.getTime();
  }
  throw new Error("no run time within 8 days");
}

/** A scheduled run's period: the previous full local day (daily) or previous seven local days (weekly). */
export function scheduledPeriod(cadence: Cadence, runAt: number): ReportPeriod {
  const d = new Date(runAt);
  const to = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const from = new Date(d.getFullYear(), d.getMonth(), d.getDate() - (cadence === "daily" ? 1 : 7)).getTime();
  return { from, to };
}

/** The local calendar day of an instant, YYYY-MM-DD. */
export function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
