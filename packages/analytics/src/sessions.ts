// KAI-127: `usage.sessions` (M10 section 7), per-agent usage from the providers' own transcripts
// for the desktop's Token analytics page, a port of Focus Queue's AgentTranscriptUsage rows. This
// file is pure: it validates the request and shapes kairosd's agents plus a transcript scan
// (transcript.ts) into the response. Only counts, IDs, labels kairosd already holds (task key,
// agent title), and day keys leave it; transcript text never reaches it (M10-C7, M10-C15).
import { instant } from "./aggregate.js";
import { UNKNOWN_DAY, dayKeyFormatter, type DayUsage, type TokenBreakdown, type TranscriptScan, type TranscriptSession } from "./transcript.js";

export const SESSIONS_FIELDS = ["from", "to", "time_zone", "cursor", "limit"] as const;
/** The longest range one request may name: 366 days. */
export const SESSIONS_MAX_RANGE_MS = 366 * 86_400_000;
/** Target maximum JSON byte size per `usage.sessions` page (well under KSP's 262,144-byte max_control_body). */
export const MAX_SESSIONS_RESPONSE_BYTES = 200_000;
/** FQ's rule when the provider reports no window: over 200k tokens of context means a 1M window. */
export const DEFAULT_CONTEXT_WINDOW = 200_000;
export const LARGE_CONTEXT_WINDOW = 1_000_000;

export interface UsageSessionsQuery {
  /** Inclusive, Unix ms. */
  from: number;
  /** Exclusive, Unix ms. */
  to: number;
  /** IANA zone for day keys; null means kairosd's local zone. */
  time_zone: string | null;
  /** Pagination offset from a previous page's `next_cursor`, or 0. */
  offset?: number;
  /** Optional row cap per page. */
  limit?: number | null;
}

export type SessionsParse = { ok: true; query: UsageSessionsQuery } | { ok: false; problem: string };

/** True when `zone` names an IANA zone this runtime knows. */
export function isTimeZone(zone: string): boolean {
  if (zone.length === 0 || zone.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates a `usage.sessions` body. Strict, like parseUsageQuery: the KSP adapter projects the
 * documented fields first, so an unknown field on the wire is ignored (M4 section 4.2), while a
 * direct call with one is refused. A failure maps to E_INVALID_ARGUMENT.
 */
export function parseUsageSessionsQuery(body: unknown): SessionsParse {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { ok: false, problem: "the request must be an object" };
  const b = body as Record<string, unknown>;
  for (const field of Object.keys(b)) {
    if (!(SESSIONS_FIELDS as readonly string[]).includes(field)) return { ok: false, problem: `unknown field ${field.slice(0, 64)}` };
  }
  const from = instant(b["from"]);
  const to = instant(b["to"]);
  if (from === null || to === null) return { ok: false, problem: "from and to must be ISO 8601 times or Unix milliseconds" };
  if (from > to) return { ok: false, problem: "from must not be after to" };
  if (to - from > SESSIONS_MAX_RANGE_MS) return { ok: false, problem: "the range must be at most 366 days" };
  const zone = b["time_zone"];
  if (zone !== undefined && zone !== null && (typeof zone !== "string" || !isTimeZone(zone))) return { ok: false, problem: "time_zone must be an IANA time zone such as America/New_York" };
  let offset = 0;
  const cursor = b["cursor"];
  if (cursor !== undefined && cursor !== null) {
    if (typeof cursor !== "string" || !/^[0-9]+$/.test(cursor)) return { ok: false, problem: "cursor must be a non-negative integer string" };
    offset = Number(cursor);
    if (!Number.isSafeInteger(offset)) return { ok: false, problem: "cursor is out of range" };
  }
  let limit: number | null = null;
  const rawLimit = b["limit"];
  if (rawLimit !== undefined && rawLimit !== null) {
    if (typeof rawLimit !== "number" || !Number.isInteger(rawLimit) || rawLimit < 1) return { ok: false, problem: "limit must be a positive integer" };
    limit = rawLimit;
  }
  return { ok: true, query: { from, to, time_zone: typeof zone === "string" ? zone : null, ...(offset > 0 ? { offset } : {}), ...(limit !== null ? { limit } : {}) } };
}

/** One Kairos agent with a provider session, as USAGE_SESSION_AGENTS_SQL returns it. */
export interface SessionAgentRow {
  agent_id: string;
  task_id: string | null;
  task_key: string | null;
  title: string | null;
  provider: string;
  /** Lowercase. */
  provider_session_id: string;
}

/**
 * Every agent of a transcript provider with a provider session ID, with its task's key. Read-only,
 * on the reader worker; no parameters.
 */
export const USAGE_SESSION_AGENTS_SQL = `
  SELECT a.id AS agent_id, a.task_id AS task_id, t.key AS task_key, a.title AS title,
    a.provider AS provider, lower(a.provider_session_id) AS provider_session_id
  FROM agents a LEFT JOIN tasks t ON t.id = a.task_id
  WHERE a.provider IN ('claude', 'codex', 'copilot', 'gemini', 'antigravity') AND a.provider_session_id IS NOT NULL AND a.provider_session_id <> ''
  ORDER BY a.id`;

export interface UsageSessionRow {
  agent_id: string;
  /** Omitted on the wire when not needed by callers. */
  task_id?: string | null;
  task_key: string | null;
  title: string | null;
  provider: "claude" | "codex" | "copilot" | "gemini" | "antigravity";
  provider_session_id: string;
  turns: number;
  first_context_tokens: number;
  peak_context_tokens: number;
  context_window: number;
  /** Omitted when `days` is non-empty and sums exactly to `totals` (callers compute it from `days`). */
  totals?: TokenBreakdown;
  days: Record<string, DayUsage>;
}

export interface UsageSessionsResult {
  sessions: UsageSessionRow[];
  files_read: number;
  files_skipped: number;
  bytes_read: number;
  data_quality: string[];
  next_cursor?: string | null;
}

/** FQ's rule: the provider's reported window, else 1M when the peak passed 200k, else 200k. */
export function contextWindow(session: Pick<TranscriptSession, "context_window" | "context_window_source" | "peak_context_tokens">): number {
  if (session.context_window_source === "reported" && session.context_window !== null && session.context_window > 0) return session.context_window;
  return session.peak_context_tokens > DEFAULT_CONTEXT_WINDOW ? LARGE_CONTEXT_WINDOW : DEFAULT_CONTEXT_WINDOW;
}

export const totalTokens = (t: TokenBreakdown): number => t.uncached_input + t.cache_read + t.cache_write + t.output;

/** The `[first, last]` day keys of [from, to) in the query's zone, or null for an empty range. */
export function dayRange(query: UsageSessionsQuery, timeZone?: string): { first: string; last: string } | null {
  if (query.to <= query.from) return null;
  const key = dayKeyFormatter(timeZone ?? query.time_zone ?? undefined);
  return { first: key(query.from), last: key(query.to - 1) };
}

const examples = (ids: readonly string[]): string => `(e.g. ${ids.slice(0, 3).join(", ")}${ids.length > 3 ? ", ..." : ""})`;

/**
 * Joins agents with the scanned sessions. Totals cover the whole session; `days` keeps only the
 * local days that [from, to) touches (a range cut mid-day keeps that whole day; the desktop asks
 * on day boundaries). An agent whose transcript changed before `from` is left out; one whose
 * transcript is missing is counted in `data_quality`. Sorted by total tokens, largest first.
 */
export function shapeUsageSessions(agents: readonly SessionAgentRow[], scans: readonly TranscriptScan[], query: UsageSessionsQuery): UsageSessionsResult {
  const range = dayRange(query);
  const scanned = new Map<string, TranscriptSession>();
  const unchanged = new Set<string>();
  for (const scan of scans) {
    for (const s of scan.sessions) scanned.set(`${s.provider}\u0000${s.provider_session_id}`, s);
    for (const id of scan.unchanged_ids ?? []) unchanged.add(id);
  }
  const seen = new Set<string>();
  const duplicates: string[] = [];
  const missing: string[] = [];
  let inferred = 0;
  const sortTotals = new Map<string, number>();
  const rows: UsageSessionRow[] = [];
  for (const agent of agents) {
    if (agent.provider !== "claude" && agent.provider !== "codex" && agent.provider !== "copilot" && agent.provider !== "gemini" && agent.provider !== "antigravity") continue;
    const id = agent.provider_session_id.toLowerCase();
    const key = `${agent.provider}\u0000${id}`;
    if (seen.has(key)) {
      duplicates.push(agent.agent_id);
      continue;
    }
    seen.add(key);
    const s = scanned.get(key);
    if (s === undefined) {
      if (!unchanged.has(id)) missing.push(agent.agent_id);
      continue;
    }
    if (s.context_window_source !== "reported") inferred += 1;
    const days: Record<string, DayUsage> = {};
    let dayCount = 0;
    let dayUncached = 0;
    let dayRead = 0;
    let dayWrite = 0;
    let dayOutput = 0;
    if (range !== null) {
      for (const [day, d] of Object.entries(s.days)) {
        if (day === UNKNOWN_DAY || day < range.first || day > range.last) continue;
        days[day] = { turns: d.turns, uncached_input: d.uncached_input, cache_read: d.cache_read, cache_write: d.cache_write, output: d.output };
        dayCount += 1;
        dayUncached += d.uncached_input;
        dayRead += d.cache_read;
        dayWrite += d.cache_write;
        dayOutput += d.output;
      }
    }
    const totals = { uncached_input: s.totals.uncached_input, cache_read: s.totals.cache_read, cache_write: s.totals.cache_write, output: s.totals.output };
    const matchesDays = dayCount > 0
      && dayUncached === totals.uncached_input
      && dayRead === totals.cache_read
      && dayWrite === totals.cache_write
      && dayOutput === totals.output;
    sortTotals.set(agent.agent_id, totalTokens(totals));
    rows.push({
      agent_id: agent.agent_id,
      task_key: agent.task_key,
      title: agent.title,
      provider: agent.provider,
      provider_session_id: id,
      turns: s.turns,
      first_context_tokens: s.first_context_tokens,
      peak_context_tokens: s.peak_context_tokens,
      context_window: contextWindow(s),
      ...(matchesDays ? {} : { totals }),
      days,
    });
  }
  rows.sort((a, b) => (sortTotals.get(b.agent_id) ?? 0) - (sortTotals.get(a.agent_id) ?? 0) || (a.agent_id < b.agent_id ? -1 : a.agent_id > b.agent_id ? 1 : 0));
  const sum = (field: "files_read" | "files_skipped" | "bytes_read" | "lines_skipped"): number => scans.reduce((n, s) => n + s[field], 0);
  const notes: string[] = [];
  if (rows.some((r) => r.provider === "copilot")) notes.push("Copilot totals come from cumulative provider snapshots, including subagents; conversation turns, context sizes, context window and daily attribution are unavailable (numeric context/turn fields use 0; window uses the existing fallback)");
  if (rows.length > 0) notes.push("turns and context sizes are the main transcript's; totals and days include Claude and Gemini subagent transcripts");
  if (missing.length > 0) notes.push(`${missing.length} agents have no local transcript ${examples(missing)}`);
  if (inferred > 0) notes.push(`${inferred} sessions report no context window; it is inferred from peak context (over 200,000 tokens means 1,000,000)`);
  if (sum("files_skipped") > 0) notes.push(`${sum("files_skipped")} transcript files or folders could not be read`);
  if (sum("lines_skipped") > 0) notes.push(`${sum("lines_skipped")} transcript lines over 1 MiB were skipped unparsed`);
  if (duplicates.length > 0) notes.push(`${duplicates.length} agents share a provider session with another agent and are counted once ${examples(duplicates)}`);
  return { sessions: rows, files_read: sum("files_read"), files_skipped: sum("files_skipped"), bytes_read: sum("bytes_read"), data_quality: notes };
}

/**
 * Slices a shaped `UsageSessionsResult` into one page guaranteed to serialize within `maxBytes`
 * (keeping headroom under KSP's `max_control_body`). Always advances by at least one row when
 * rows remain, so callers cannot stall.
 */
export function paginateUsageSessions(
  result: UsageSessionsResult,
  offset = 0,
  limit: number | null = null,
  maxBytes: number = MAX_SESSIONS_RESPONSE_BYTES,
): UsageSessionsResult {
  const start = Math.max(0, Math.min(offset, result.sessions.length));
  const isFirst = start === 0;
  const meta: Omit<UsageSessionsResult, "sessions"> = isFirst
    ? { files_read: result.files_read, files_skipped: result.files_skipped, bytes_read: result.bytes_read, data_quality: result.data_quality, next_cursor: null }
    : { files_read: 0, files_skipped: 0, bytes_read: 0, data_quality: [], next_cursor: null };
  // Reserve headroom for the KSP response envelope and a worst-case cursor string.
  let used = Buffer.byteLength(JSON.stringify({ ...meta, sessions: [], next_cursor: "9999999999" }), "utf8") + 256;
  const page: UsageSessionRow[] = [];
  const cap = limit === null ? result.sessions.length : Math.min(result.sessions.length, start + limit);
  let i = start;
  for (; i < cap; i += 1) {
    const row = result.sessions[i]!;
    const cost = Buffer.byteLength(JSON.stringify(row), "utf8") + (page.length > 0 ? 1 : 0);
    if (page.length > 0 && used + cost > maxBytes) break;
    page.push(row);
    used += cost;
  }
  const next_cursor = i < result.sessions.length ? String(i) : null;
  return { ...meta, sessions: page, next_cursor };
}
