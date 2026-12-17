// KAI-117: the M10 transcript scan (P5's second path) for M11 reports. It reads only the provider
// sessions a report names, files modified since the period began, and reconciles them with
// usage_events by provider session ID; mismatches become the report's data-quality warnings.
// Counts only: @kairos/analytics' scan never keeps prompt or message text.
import type { GenerateContext, TranscriptOutcome, TranscriptSession } from "@kairos/reports";

type Analytics = typeof import("@kairos/analytics");

export interface TranscriptStorage {
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

export function reportTranscripts(analytics: Analytics, storage: TranscriptStorage, roots: { claude?: string; codex?: string[]; copilot?: string[]; gemini?: string[]; antigravity?: string[] } = {}): NonNullable<GenerateContext["transcripts"]> {
  return async (wanted, period): Promise<TranscriptOutcome | null> => {
    const ids = (provider: string) => wanted.filter((w) => w.provider === provider).map((w) => w.provider_session_id.toLowerCase());
    const claudeIds = ids("claude");
    const codexIds = ids("codex");
    const empty = { sessions: [], files_read: 0, files_skipped: 0, bytes_read: 0, lines_skipped: 0 };
    const copilotIds = ids("copilot");
    const geminiIds = ids("gemini");
    const antigravityIds = ids("antigravity");
    const [claude, codex, copilot, gemini, antigravity] = await Promise.all([
      claudeIds.length === 0 ? empty : analytics.scanClaudeTranscripts({ sessionIds: claudeIds, since: period.from, ...(roots.claude === undefined ? {} : { root: roots.claude }) }),
      codexIds.length === 0 ? empty : analytics.scanCodexSessions({ sessionIds: codexIds, since: period.from, ...(roots.codex === undefined ? {} : { root: roots.codex }) }),
      copilotIds.length === 0 ? empty : analytics.scanCopilotSessions({ sessionIds: copilotIds, since: period.from, ...(roots.copilot === undefined ? {} : { root: roots.copilot }) }),
      geminiIds.length === 0 ? empty : analytics.scanGeminiSessions({ sessionIds: geminiIds, since: period.from, ...(roots.gemini === undefined ? {} : { root: roots.gemini }) }),
      antigravityIds.length === 0 ? empty : analytics.scanAntigravitySessions({ sessionIds: antigravityIds, since: period.from, ...(roots.antigravity === undefined ? {} : { root: roots.antigravity }) }),
    ]);
    const sessions = [...claude.sessions, ...codex.sessions, ...copilot.sessions, ...gemini.sessions, ...antigravity.sessions];
    const wantedKeys = new Set(wanted.map((w) => `${w.provider}\u0000${w.provider_session_id.toLowerCase()}`));
    const eventSide = (await storage.query<Parameters<Analytics["reconcileTranscriptUsage"]>[1]>("usage.session_totals", { from: period.from, to: period.to })).filter((e) =>
      wantedKeys.has(`${e.provider}\u0000${e.provider_session_id}`),
    );
    const reconciled = analytics.reconcileTranscriptUsage(sessions, eventSide, { from: period.from, to: period.to });
    return {
      sessions: sessions.map(
        (s): TranscriptSession => ({
          provider: s.provider,
          provider_session_id: s.provider_session_id,
          turns: s.turns,
          first_context_tokens: s.first_context_tokens,
          peak_context_tokens: s.peak_context_tokens,
          days: Object.fromEntries(Object.entries(s.days).map(([day, d]) => [day, { turns: d.turns, uncached_input: d.uncached_input, cache_read: d.cache_read, cache_write: d.cache_write, output: d.output }])),
        }),
      ),
      files_read: claude.files_read + codex.files_read + copilot.files_read + gemini.files_read + antigravity.files_read,
      files_skipped: claude.files_skipped + codex.files_skipped + copilot.files_skipped + gemini.files_skipped + antigravity.files_skipped,
      bytes_read: claude.bytes_read + codex.bytes_read + copilot.bytes_read + gemini.bytes_read + antigravity.bytes_read,
      warnings: reconciled.data_quality,
    };
  };
}
