// KAI-127 lane 3: one Token analytics snapshot, read when the page opens (Focus Queue's `reload`).
// `usage.query`'s own `day` dimension is a UTC day, so the page asks once per local day with that
// day's midnights as `from` and `to`; days then follow the Mac's time zone. `usage.sessions` is one
// call over the same 30 days. A kairosd without either addition degrades to what it can answer.
import type { KairosBridge } from "../../bridge.js";
import { errorCode, isRefused, isUnavailable, loadUsageSessions, queryUsage, type UsageDimension, type UsageSession } from "../../api/analytics.js";
import { addDays, dayStart } from "./format.js";
import { LEGACY_KEY, loadWindow, type AgentUsage, type AnalyticsInput, type Breakdown, type UsageCell } from "./model.js";

/** At most this many `usage.query` calls in flight. */
const PARALLEL = 6;
export const FULL_GROUP_BY: UsageDimension[] = ["source", "component", "provider"];
export const LEGACY_GROUP_BY: UsageDimension[] = ["provider"];

const message = (error: unknown): string => {
  const text = error instanceof Error ? error.message : String(error);
  const code = errorCode(error);
  return code !== null && !text.includes(code) ? `${code}: ${text}` : text;
};

async function pool<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await run(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export function sessionToAgent(s: UsageSession): AgentUsage {
  const breakdown = (c: { uncached_input: number; cache_read: number; cache_write: number; output: number }): Breakdown =>
    ({ uncachedInput: c.uncached_input, cacheRead: c.cache_read, cacheWrite: c.cache_write, output: c.output });
  return {
    id: s.agent_id, sessionId: s.provider_session_id, taskKey: s.task_key, title: s.title, provider: s.provider,
    turns: s.turns, firstContext: s.first_context_tokens, peakContext: s.peak_context_tokens,
    // Focus Queue's rule when the provider does not report a window.
    contextWindow: s.context_window > 0 ? s.context_window : s.peak_context_tokens > 200_000 ? 1_000_000 : 200_000,
    totals: breakdown(s.totals),
    daily: Object.fromEntries(Object.entries(s.days).map(([day, c]) => [day, breakdown(c)])),
  };
}

async function loadUsage(bridge: KairosBridge, days: string[], timeZone: string, tomorrow: string): Promise<AnalyticsInput["usage"]> {
  const windows = days.map((day, i) => ({ day, from: dayStart(day, timeZone), to: dayStart(days[i + 1] ?? tomorrow, timeZone) }));
  const ask = async (w: (typeof windows)[number], groupBy: UsageDimension[]): Promise<UsageCell[]> => {
    const result = await queryUsage(bridge, { group_by: groupBy, from: w.from, to: w.to });
    return result.rows.map((row) => ({
      day: w.day,
      source: row.key["source"] ?? LEGACY_KEY,
      component: row.key["component"] ?? LEGACY_KEY,
      provider: row.key["provider"] ?? "none",
      estimated: row.estimated_input_tokens,
      reportedInput: row.reported_input_tokens,
      reportedOutput: row.reported_output_tokens,
      reportedTotal: row.reported_total_tokens,
      cached: row.cached_input_tokens,
      runs: row.runs,
      estimatedOnlyRuns: row.estimated_only_runs,
    }));
  };
  try {
    // Today first: it tells whether this kairosd groups by source and component.
    const today = windows[windows.length - 1]!;
    let groupBy = FULL_GROUP_BY;
    let first: UsageCell[];
    try {
      first = await ask(today, groupBy);
    } catch (error) {
      if (!isRefused(error)) throw error;
      groupBy = LEGACY_GROUP_BY;
      first = await ask(today, groupBy);
    }
    const rest = await pool(windows.slice(0, -1), PARALLEL, (w) => ask(w, groupBy));
    return { state: groupBy === FULL_GROUP_BY ? "full" : "legacy", cells: [...rest.flat(), ...first], message: null, dataQuality: [] };
  } catch (error) {
    return { state: isUnavailable(error) ? "unavailable" : "failed", cells: [], message: message(error), dataQuality: [] };
  }
}

/** kairosd's longest `usage.sessions` range: 366 days (packages/analytics/src/sessions.ts). */
export const SESSIONS_MAX_RANGE_MS = 366 * 86_400_000;
/** Days of agent history the averages cover: today and the 365 days before it. */
export const SESSIONS_DAYS = 366;

/**
 * The `usage.sessions` window: from the start of the local day 365 days back to the start of
 * tomorrow. kairosd leaves out agents whose transcripts last changed before `from`, so the widest
 * range it allows gives the averages the most agents. A DST shift cannot push it past the limit.
 */
export function sessionsWindow(tomorrow: string, timeZone: string): { from: number; to: number } {
  const to = dayStart(tomorrow, timeZone);
  return { from: Math.max(dayStart(addDays(tomorrow, -SESSIONS_DAYS), timeZone), to - SESSIONS_MAX_RANGE_MS), to };
}

const MAX_SESSION_PAGES = 100;

async function loadSessions(bridge: KairosBridge, timeZone: string, tomorrow: string): Promise<AnalyticsInput["sessions"]> {
  try {
    const window = sessionsWindow(tomorrow, timeZone);
    const sessions: UsageSession[] = [];
    let dataQuality: string[] = [];
    let filesRead = 0;
    let cursor: string | null = null;
    for (let page = 0; page < MAX_SESSION_PAGES; page += 1) {
      const result = await loadUsageSessions(bridge, {
        ...window,
        time_zone: timeZone,
        ...(cursor === null ? {} : { cursor }),
      });
      if (page === 0) {
        dataQuality = result.data_quality;
        filesRead = result.files_read;
      }
      sessions.push(...result.sessions);
      if (result.next_cursor === null || result.next_cursor === cursor || result.sessions.length === 0) break;
      cursor = result.next_cursor;
    }
    return { state: "ready", agents: sessions.map(sessionToAgent), message: null, dataQuality, filesRead };
  } catch (error) {
    return { state: isUnavailable(error) ? "unavailable" : "failed", agents: [], message: message(error), dataQuality: [], filesRead: 0 };
  }
}

/** Reads one snapshot. Never throws: each half reports its own state. */
export async function loadAnalyticsInput(bridge: KairosBridge, now: number, timeZone: string): Promise<AnalyticsInput> {
  const { days, tomorrow } = loadWindow(now, timeZone);
  const [usage, sessions] = await Promise.all([loadUsage(bridge, days, timeZone, tomorrow), loadSessions(bridge, timeZone, tomorrow)]);
  return { now, timeZone, usage, sessions };
}
