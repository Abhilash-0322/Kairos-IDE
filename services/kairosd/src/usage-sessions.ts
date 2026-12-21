// KAI-127: `usage.sessions` in kairosd (M10 section 7, section 13.1). Reads the agents on the
// reader worker (`usage.session_agents`, read-only), scans their providers' local transcripts
// with @kairos/analytics' scanners, and shapes the per-agent rows. Like M11 report generation
// (reports/service.ts), the scan stays off the control loop's critical path at P3: one scan at a
// time, yielding between files, identical concurrent requests sharing one scan, and a short
// waiting line beyond which callers get E_BUSY. A per-file cache keyed by path, size, and mtime
// makes reopening the page cheap. Counts only: no transcript text enters the answer.
import {
  MAX_SESSIONS_RESPONSE_BYTES,
  TranscriptFileCache,
  paginateUsageSessions,
  parseUsageSessionsQuery,
  scanClaudeTranscripts,
  scanCodexSessions,
  scanCopilotSessions,
  scanAntigravitySessions, scanGeminiSessions,
  shapeUsageSessions,
  type SessionAgentRow,
  type TranscriptScan,
  type UsageSessionsResult,
} from "@kairos/analytics";
import { kspError } from "@kairos/ksp/ksp";
import { failWith } from "./ksp/handlers.js";

export interface UsageSessionsStorage {
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

export interface UsageSessionsOptions {
  /** Claude projects directory, Codex session directories, Copilot session-state and Gemini `.gemini/tmp`, Antigravity `.gemini/antigravity-cli/brain`; default under the home directory. */
  roots?: { claude?: string | readonly string[]; codex?: string | readonly string[]; copilot?: string | readonly string[]; gemini?: string | readonly string[]; antigravity?: string | readonly string[] };
  cache?: TranscriptFileCache;
  /** Requests that may wait behind the running scan before E_BUSY; default 4. */
  maxWaiting?: number;
  /** Maximum JSON bytes per response page; default MAX_SESSIONS_RESPONSE_BYTES (200,000). */
  maxResponseBytes?: number;
  /** How long a shaped scan result is cached for subsequent cursor pages; default 60,000 ms. */
  pageCacheTtlMs?: number;
}

const EMPTY: TranscriptScan = { sessions: [], files_read: 0, files_skipped: 0, bytes_read: 0, lines_skipped: 0, unchanged_ids: [] };
const PAGE_CACHE_TTL_MS = 60_000;
const PAGE_CACHE_MAX = 4;

export class UsageSessions {
  readonly cache: TranscriptFileCache;
  readonly #storage: UsageSessionsStorage;
  readonly #options: UsageSessionsOptions;
  #tail: Promise<unknown> = Promise.resolve();
  #pending = 0;
  readonly #inflight = new Map<string, Promise<UsageSessionsResult>>();
  readonly #pages = new Map<string, { at: number; result: UsageSessionsResult }>();

  constructor(storage: UsageSessionsStorage, options: UsageSessionsOptions = {}) {
    this.#storage = storage;
    this.#options = options;
    this.cache = options.cache ?? new TranscriptFileCache();
  }

  /** Validates, then answers one byte-bounded page from a serialized scan (cached briefly for cursor paging). */
  async query(body: unknown): Promise<UsageSessionsResult> {
    const parsed = parseUsageSessionsQuery(body);
    if (!parsed.ok) return failWith(kspError("E_INVALID_ARGUMENT", parsed.problem));
    const { query } = parsed;
    const offset = query.offset ?? 0;
    const limit = query.limit ?? null;
    const maxBytes = this.#options.maxResponseBytes ?? MAX_SESSIONS_RESPONSE_BYTES;
    const key = JSON.stringify({ from: query.from, to: query.to, time_zone: query.time_zone });
    const ttl = this.#options.pageCacheTtlMs ?? PAGE_CACHE_TTL_MS;
    if (offset > 0 && ttl > 0) {
      const cached = this.#pages.get(key);
      if (cached !== undefined && Date.now() - cached.at <= ttl) {
        return paginateUsageSessions(cached.result, offset, limit, maxBytes);
      }
    }
    const full = await this.#scan(key, query);
    if (ttl > 0) {
      if (this.#pages.size >= PAGE_CACHE_MAX && !this.#pages.has(key)) {
        const oldest = this.#pages.keys().next().value;
        if (oldest !== undefined) this.#pages.delete(oldest);
      }
      this.#pages.set(key, { at: Date.now(), result: full });
    }
    return paginateUsageSessions(full, offset, limit, maxBytes);
  }

  #scan(key: string, query: { from: number; to: number; time_zone: string | null }): Promise<UsageSessionsResult> {
    const shared = this.#inflight.get(key);
    if (shared !== undefined) return shared;
    if (this.#pending > (this.#options.maxWaiting ?? 4)) return failWith(kspError("E_BUSY", "a usage scan is already running; retry shortly"));
    this.#pending += 1;
    const run = this.#tail.then(async () => {
      const agents = await this.#storage.query<SessionAgentRow[]>("usage.session_agents", {});
      const ids = (provider: string) => agents.filter((a) => a.provider === provider).map((a) => a.provider_session_id);
      const claudeIds = ids("claude");
      const codexIds = ids("codex");
      const common = { since: query.from, cache: this.cache, ...(query.time_zone === null ? {} : { timeZone: query.time_zone }) };
      const roots = this.#options.roots ?? {};
      // Sequential, not parallel: one provider's files at a time keeps the scan's share of the loop small.
      const claude = claudeIds.length === 0 ? EMPTY : await scanClaudeTranscripts({ ...common, sessionIds: claudeIds, ...(roots.claude === undefined ? {} : { root: roots.claude }) });
      const codex = codexIds.length === 0 ? EMPTY : await scanCodexSessions({ ...common, sessionIds: codexIds, ...(roots.codex === undefined ? {} : { root: roots.codex }) });
      const copilotIds = ids("copilot");
      const copilot = copilotIds.length === 0 ? EMPTY : await scanCopilotSessions({ ...common, sessionIds: copilotIds, ...(roots.copilot === undefined ? {} : { root: roots.copilot }) });
      const geminiIds = ids("gemini");
      const gemini = geminiIds.length === 0 ? EMPTY : await scanGeminiSessions({ ...common, sessionIds: geminiIds, ...(roots.gemini === undefined ? {} : { root: roots.gemini }) });
      const antigravityIds = ids("antigravity");
      const antigravity = antigravityIds.length === 0 ? EMPTY : await scanAntigravitySessions({ ...common, sessionIds: antigravityIds, ...(roots.antigravity === undefined ? {} : { root: roots.antigravity }) });
      return shapeUsageSessions(agents, [claude, codex, copilot, gemini, antigravity], query);
    });
    const done = run.finally(() => {
      this.#pending -= 1;
      this.#inflight.delete(key);
    });
    this.#tail = done.catch(() => undefined);
    this.#inflight.set(key, done);
    return done;
  }
}
