// KAI-128 lane 3: the Schedule page's per-device choices (Focus Queue's @AppStorage keys
// scheduleTimelineRangeHours, scheduleTimelineAllProjects, scheduleTimelineTimeZone). Kept in
// localStorage like shell/view-prefs.ts: a lost or malformed value reads as the defaults, and
// a storage error never throws (the choice then lasts for this run only).
import { DEFAULT_RANGE_HOURS, isScheduleRange, isTimeZone, type ScheduleRangeHours } from "@kairos/domain/schedule";

/** `zone` "" means this Mac's zone. */
export type SchedulePrefs = { rangeHours: ScheduleRangeHours; allProjects: boolean; zone: string };

export const SCHEDULE_PREFS_KEY = "kairos.schedule.prefs";
export const DEFAULT_SCHEDULE_PREFS: SchedulePrefs = { rangeHours: DEFAULT_RANGE_HOURS, allProjects: false, zone: "" };

export function parseSchedulePrefs(raw: string | null): SchedulePrefs {
  if (raw === null || raw === "") return DEFAULT_SCHEDULE_PREFS;
  try {
    const value = JSON.parse(raw) as unknown;
    if (typeof value !== "object" || value === null) return DEFAULT_SCHEDULE_PREFS;
    const v = value as Record<string, unknown>;
    const zone = typeof v["zone"] === "string" && (v["zone"] === "" || isTimeZone(v["zone"])) ? v["zone"] : "";
    return {
      rangeHours: isScheduleRange(v["rangeHours"]) ? v["rangeHours"] : DEFAULT_RANGE_HOURS,
      allProjects: v["allProjects"] === true,
      zone,
    };
  } catch {
    return DEFAULT_SCHEDULE_PREFS;
  }
}

type Storage = { getItem(key: string): string | null; setItem(key: string, value: string): void };

function browserStorage(): Storage | null {
  try { return typeof window === "undefined" ? null : window.localStorage; } catch { return null; }
}

export function readSchedulePrefs(storage: Storage | null = browserStorage()): SchedulePrefs {
  try { return parseSchedulePrefs(storage?.getItem(SCHEDULE_PREFS_KEY) ?? null); } catch { return DEFAULT_SCHEDULE_PREFS; }
}

export function saveSchedulePrefs(prefs: SchedulePrefs, storage: Storage | null = browserStorage()): void {
  try { storage?.setItem(SCHEDULE_PREFS_KEY, JSON.stringify(prefs)); } catch { /* Kept for this run only. */ }
}
