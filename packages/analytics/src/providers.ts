// Provider-reported counts (M10 section 4, master plan B6). Adapters and hooks hand raw provider
// records here; only counts, a model name, and an ID leave. Prompt, message, and tool text are
// parsed past and never kept (M10 section 5 rule 3).
//
// Codex: rollout `event_msg` records of type `token_count`. `info.last_token_usage` is the turn;
// `input_tokens` already includes `cached_input_tokens`. Codex repeats the record, so only a
// change in `info.total_token_usage` is a new turn (Focus Queue AgentTranscriptUsage.parseCodex).
// Claude: `message.usage` on assistant records. `input_tokens` excludes the cache, so cached =
// cache_read_input_tokens + cache_creation_input_tokens. One message repeats its usage on every
// content block, so a message counts once by its ID (Focus Queue AgentTranscriptUsage.parseClaude).
// Gemini: `tokens` on `type: "gemini"` chat messages, counted once by message ID (GeminiUsageReader).
// Antigravity: token counts on model steps, counted once by step (AntigravityUsageReader).
import { isUsageName, type UsageEventInput } from "./event.js";

export interface ProviderCounts {
  actual_input_tokens: number | null;
  actual_output_tokens: number | null;
  actual_total_tokens: number | null;
  cached_input_tokens: number | null;
}

export interface ProviderTurn {
  /** Stable within the run, so a re-read yields the same usage event ID (idempotent by id and revision). */
  key: string;
  ts: number | null;
  model: string | null;
  counts: ProviderCounts;
}

const MAX_LINE = 1 << 20;
const int = (v: unknown): number | null => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : null);
const obj = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

function parse(line: string): Record<string, unknown> | null {
  if (line.length > MAX_LINE || line.trim() === "") return null;
  try {
    return obj(JSON.parse(line));
  } catch {
    return null;
  }
}

const time = (v: unknown): number | null => {
  const t = typeof v === "string" ? Date.parse(v) : Number.NaN;
  return Number.isFinite(t) ? t : null;
};

/** Reads one Codex rollout file's lines in order; returns a turn for each new token_count total. */
export class CodexUsageReader {
  #lastTotal: string | null = null;
  #turns = 0;
  #model: string | null = null;

  next(line: string): ProviderTurn | null {
    const record = parse(line);
    const payload = obj(record?.["payload"]);
    if (record === null || payload === null) return null;
    if (record["type"] === "turn_context" && typeof payload["model"] === "string") {
      this.#model = payload["model"];
      return null;
    }
    if (record["type"] !== "event_msg" || payload["type"] !== "token_count") return null;
    const info = obj(payload["info"]);
    const total = obj(info?.["total_token_usage"]);
    const last = obj(info?.["last_token_usage"]);
    if (total === null || last === null) return null;
    const key = JSON.stringify([int(total["input_tokens"]), int(total["cached_input_tokens"]), int(total["output_tokens"]), int(total["total_tokens"])]);
    if (key === this.#lastTotal) return null;
    this.#lastTotal = key;
    this.#turns += 1;
    return {
      key: `t${this.#turns}`,
      ts: time(record["timestamp"]),
      model: this.#model,
      counts: {
        actual_input_tokens: int(last["input_tokens"]),
        actual_output_tokens: int(last["output_tokens"]),
        actual_total_tokens: int(last["total_tokens"]),
        cached_input_tokens: int(last["cached_input_tokens"]),
      },
    };
  }
}

/** Claude `message.usage` to counts. */
export function claudeCounts(usage: Record<string, unknown>): ProviderCounts | null {
  const input = int(usage["input_tokens"]);
  const output = int(usage["output_tokens"]);
  if (input === null && output === null) return null;
  const read = int(usage["cache_read_input_tokens"]);
  const write = int(usage["cache_creation_input_tokens"]);
  return {
    actual_input_tokens: input,
    actual_output_tokens: output,
    actual_total_tokens: null,
    cached_input_tokens: read === null && write === null ? null : (read ?? 0) + (write ?? 0),
  };
}

/** Reads one Claude transcript's lines in order; returns a turn for each assistant message, once. */
export class ClaudeUsageReader {
  readonly #seen = new Set<string>();

  next(line: string): ProviderTurn | null {
    const record = parse(line);
    const message = obj(record?.["message"]);
    const usage = obj(message?.["usage"]);
    if (record === null || message === null || usage === null) return null;
    const id = typeof message["id"] === "string" ? message["id"] : null;
    if (id === null || !/^[A-Za-z0-9_-]{1,100}$/.test(id) || this.#seen.has(id)) return null;
    const counts = claudeCounts(usage);
    if (counts === null) return null;
    this.#seen.add(id);
    return { key: id, ts: time(record["timestamp"]), model: typeof message["model"] === "string" ? message["model"] : null, counts };
  }
}

export interface ProviderTurnContext {
  task_id: string;
  run_id: string;
  provider: string;
  /** Where the counts came from: "hook", "transcript", or an adapter name. */
  source: string;
  /** Used when the record carries no timestamp. */
  now: number;
}

/** One provider-reported usage event. It holds no text, so its characters (and estimate) are 0. */
export function providerTurnEvent(turn: ProviderTurn, ctx: ProviderTurnContext): UsageEventInput {
  return {
    id: `${ctx.run_id}.${ctx.provider}.${turn.key}`,
    ts: turn.ts ?? ctx.now,
    source: ctx.source,
    component: "provider_turn",
    provider: ctx.provider,
    // A model name usage_events would refuse (for example "<synthetic>") is dropped, not the counts.
    model: isUsageName(turn.model) ? turn.model : null,
    task_id: ctx.task_id,
    run_id: ctx.run_id,
    scope: null,
    characters: 0,
    ...turn.counts,
  };
}

/** Copilot 1.0.121 assistant.usage. Cache reads AND writes are inside inputTokens.
 * Only per-call receipts count; session snapshots, aggregate usage files and checkpoints do not.
 * A forwarded subagent call shares its API ID, so replay/copy records cannot double count it.
 */
export class CopilotUsageReader {
  readonly #seen = new Set<string>();
  next(line: string): ProviderTurn | null {
    const record = parse(line);
    if (record?.["type"] !== "assistant.usage" || record["checkpoint"] === true) return null;
    const data = obj(record["data"]);
    if (data === null) return null;
    const call = typeof data["apiCallId"] === "string" ? data["apiCallId"] : record["id"];
    if (typeof call !== "string" || !/^[A-Za-z0-9_.:-]{1,200}$/.test(call) || this.#seen.has(call)) return null;
    const input = int(data["inputTokens"]);
    const output = int(data["outputTokens"]);
    if (input === null && output === null) return null;
    const read = int(data["cacheReadTokens"]);
    const write = int(data["cacheWriteTokens"]);
    const cached = read === null && write === null ? null : (read ?? 0) + (write ?? 0);
    // Contradictory provider counts stay unknown rather than inflating reported input.
    if (input !== null && cached !== null && cached > input) return null;
    this.#seen.add(call);
    return {
      key: call, ts: time(record["occurredAt"]) ?? time(record["timestamp"]),
      model: typeof data["model"] === "string" ? data["model"] : null,
      counts: { actual_input_tokens: input, actual_output_tokens: output, actual_total_tokens: input !== null && output !== null ? input + output : null, cached_input_tokens: cached },
    };
  }
}

/** Antigravity CLI 1.5 transcript steps: `PLANNER_RESPONSE` from `MODEL` carries one model call's tokens.
 * `input_tokens` excludes `cache_read_tokens` and `output_tokens` includes thinking (checked against the
 * API's usageMetadata). The counts here follow Gemini's convention: input includes the cached part.
 */
export class AntigravityUsageReader {
  readonly #seen = new Set<string>();
  next(line: string): ProviderTurn | null {
    const record = parse(line);
    if (record?.["type"] !== "PLANNER_RESPONSE" || record["source"] !== "MODEL") return null;
    const step = int(record["step_index"]);
    const uncached = int(record["input_tokens"]);
    const output = int(record["output_tokens"]);
    if (step === null || (uncached === null && output === null)) return null;
    // A rewind can reuse a step number; its time tells the two calls apart.
    const key = `${step}:${String(record["created_at"])}`;
    if (this.#seen.has(key)) return null;
    this.#seen.add(key);
    const cached = int(record["cache_read_tokens"]);
    const input = uncached === null ? null : uncached + (cached ?? 0);
    return {
      key, ts: time(record["created_at"]),
      model: typeof record["model"] === "string" ? record["model"] : null,
      counts: { actual_input_tokens: input, actual_output_tokens: output, actual_total_tokens: input !== null && output !== null ? input + output : null, cached_input_tokens: cached },
    };
  }
}

/** Gemini CLI 0.73 chat records: `tokens` on a `type: "gemini"` message is the API's usageMetadata.
 * `input` (promptTokenCount) already includes `cached`; `tool` (toolUsePromptTokenCount) is further
 * input; `output` (candidatesTokenCount) excludes `thoughts`, which are billed as output. Gemini
 * re-appends a whole message under the same ID each time it changes and sets its tokens once, so a
 * message counts once by ID. `$patch`/`$rewindTo` records only edit history and never carry tokens.
 */
export class GeminiUsageReader {
  readonly #seen = new Set<string>();
  next(line: string): ProviderTurn | null {
    const record = parse(line);
    if (record?.["type"] !== "gemini") return null;
    const tokens = obj(record["tokens"]);
    const id = record["id"];
    if (tokens === null || typeof id !== "string" || !/^[A-Za-z0-9_.:-]{1,200}$/.test(id) || this.#seen.has(id)) return null;
    const prompt = int(tokens["input"]);
    const candidates = int(tokens["output"]);
    if (prompt === null && candidates === null) return null;
    const input = prompt === null ? null : prompt + (int(tokens["tool"]) ?? 0);
    const output = candidates === null ? null : candidates + (int(tokens["thoughts"]) ?? 0);
    const cached = int(tokens["cached"]);
    // Contradictory provider counts stay unknown rather than inflating reported input.
    if (input !== null && cached !== null && cached > input) return null;
    this.#seen.add(id);
    return {
      key: id, ts: time(record["timestamp"]),
      model: typeof record["model"] === "string" ? record["model"] : null,
      counts: { actual_input_tokens: input, actual_output_tokens: output, actual_total_tokens: int(tokens["total"]), cached_input_tokens: cached },
    };
  }
}

export interface CopilotModelUsage {
  model: string | null;
  counts: ProviderCounts;
  cache_read: number;
  cache_write: number;
}

/** One cumulative snapshot, from usage-output-file or session.shutdown/checkpoint data.
 * Prefer providerModelMetrics over legacy modelMetrics: they describe the SAME usage.
 * agentMetrics is another overlapping grouping and is deliberately never added.
 */
export function copilotSnapshot(data: unknown): CopilotModelUsage[] | null {
  const d = obj(data);
  if (d === null) return null;
  const providerMetrics = Array.isArray(d["providerModelMetrics"]) ? d["providerModelMetrics"] : [];
  const legacy = obj(d["modelMetrics"]);
  const entries: { model: unknown; metrics: unknown }[] = providerMetrics.length > 0
    ? providerMetrics.map((v) => ({ model: obj(v)?.["modelId"], metrics: obj(v)?.["metrics"] }))
    : legacy === null ? [] : Object.entries(legacy).map(([model, metrics]) => ({ model, metrics }));
  if (entries.length === 0) return null;
  const out: CopilotModelUsage[] = [];
  for (const entry of entries) {
    const u = obj(obj(entry.metrics)?.["usage"]);
    const input = int(u?.["inputTokens"]);
    const output = int(u?.["outputTokens"]);
    const read = int(u?.["cacheReadTokens"]);
    const write = int(u?.["cacheWriteTokens"]);
    if (input === null || output === null || read === null || write === null || read + write > input) return null;
    out.push({ model: isUsageName(entry.model) ? entry.model : null, cache_read: read, cache_write: write,
      counts: { actual_input_tokens: input, actual_output_tokens: output, actual_total_tokens: input + output, cached_input_tokens: read + write } });
  }
  return out;
}
