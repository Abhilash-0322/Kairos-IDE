// Outline 1.8 in kairosd: the Analytics group (M4 section 6, M10 section 7) and the AP-D5-6
// status marker. Writes go through @kairos/analytics' storage handler module
// (ANALYTICS_HANDLER_MODULE, loaded into the writer worker beside M8's):
// - usage.record: fire-and-forget. It validates, queues, and answers {} at once. It never blocks
//   or fails a launch or a model request; rows leave in batches (200 rows or 250 ms) at the back
//   of the writer queue, and every drop is counted and traced (M10 section 9).
// - usage.query: aggregates on the reader worker.
// - usage.sessions (KAI-127): per-agent transcript usage, scanned off the critical path (usage-sessions.ts).
// - status.feedback: one mark, with every arm's view and the observation cursor added at receipt.
// - status samples: fire-and-forget like usage, for the coordinator's shadow arms.
// - the daily S2 job that appends status_expiry_estimates.
import {
  StatusSampler,
  TelemetryQueue,
  UsageRecorder,
  armsProblems,
  countedLaunchPromptEvent,
  countedScopedContextEvent,
  feedbackInput,
  isStatusCaptureRef,
  isStatusCaptureStamp,
  isUsageName,
  parseStatusMark,
  validateSampleRow,
  type BatchResult,
  type DropKind,
  type StatusSampleRow,
  type TelemetryCounters,
  type UsageQueryResult,
  type UsageSessionsResult,
} from "@kairos/analytics";
import { isId, type StatusView } from "@kairos/domain";
import { kspError } from "@kairos/ksp/ksp";
import { KspFailure, failWith, type RuntimeBinding } from "./ksp/handlers.js";
import type { LaunchUsageManifest } from "./launch/usage.js";
import type { ResolvedStatusFrame } from "./ksp/status-source.js";
import type { CaptureStatusAnalytics } from "./usage-adapter.js";
import { UsageSessions, type UsageSessionsOptions } from "./usage-sessions.js";

export { ANALYTICS_HANDLER_MODULE, TELEMETRY_LIMITS } from "@kairos/analytics";

/** The part of @kairos/storage's Storage this module uses. */
export interface UsageStorage {
  apply(name: string, args: unknown): Promise<{ result: unknown }>;
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

/** Every arm's current StatusView for an agent; empty until the coordinator runs resolvers (1.7, M8). */
export type ArmSource = (agentId: string) => Record<string, StatusView>;

export interface UsageServiceOptions {
  /** `status.display_arm` (AP-D5-6 section 3.1), default `control`. */
  displayArm?: string;
  arms?: ArmSource;
  /** The provider CLI version of the agent's current runtime, when the coordinator knows it. */
  providerVersion?: (agentId: string) => string | null;
  /** Production: one coherent capture from the actual status bridge, including exact-ref version. */
  captureStatus?: CaptureStatusAnalytics;
  newId: () => string;
  now?: () => number;
  trace?: (event: string, detail: Record<string, unknown>) => void;
  /** Batch timing; defaults are M5 section 3.4's. */
  batchMs?: number;
  /** Run the S2 job this often (default daily); 0 disables the timer. */
  expiryJobMs?: number;
  /** `usage.sessions` transcript roots and cache (KAI-127); defaults read the home directory. */
  sessions?: UsageSessionsOptions;
}

export const DAY_MS = 86_400_000;

const LAUNCH_FIELDS = ["version", "task_id", "agent_id", "session_id", "runtime_id", "runtime_epoch", "ts",
  "agent_launch_event_id", "scoped_context_event_id", "provider", "provider_version", "model", "prompt_characters",
  "prompt_coverage", "whole_provider_prompt_characters", "scoped_context_characters", "context_metadata",
  "x_tokens", "cap_tokens", "selected_facts", "excluded_facts"] as const satisfies readonly (keyof LaunchUsageManifest)[];
const count = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/** This port accepts counts and canonical identities only, including at runtime. */
function validLaunchManifest(value: LaunchUsageManifest): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (Object.keys(value).some((field) => !(LAUNCH_FIELDS as readonly string[]).includes(field))) return false;
  return value.version === 1 && [value.task_id, value.agent_id, value.session_id, value.runtime_id,
    value.agent_launch_event_id, value.scoped_context_event_id].every(isId) &&
    value.agent_launch_event_id !== value.scoped_context_event_id &&
    count(value.ts) && Number.isSafeInteger(value.runtime_epoch) && value.runtime_epoch >= 1 &&
    isUsageName(value.provider) && (value.provider_version === null || isUsageName(value.provider_version)) &&
    (value.model === null || isUsageName(value.model)) && value.prompt_coverage === "kairos_provided_only" &&
    value.whole_provider_prompt_characters === null && count(value.prompt_characters) && count(value.scoped_context_characters);
}

/** M5 section 5.3: a storage or handler refusal keeps its KSP code; anything else is E_INTERNAL. */
const STORAGE_KSP: Readonly<Record<string, string>> = {
  S_BUSY: "E_BUSY",
  S_QUEUE_FULL: "E_BUSY",
  S_FULL: "E_DISK_FULL",
  S_IO: "E_STORAGE",
  S_CORRUPT: "E_STORAGE",
  S_CONSTRAINT: "E_INVALID_ARGUMENT",
};

function mapped(error: unknown): never {
  if (error instanceof KspFailure) throw error;
  const code = String((error as { code?: unknown })?.code ?? "");
  const message = String((error as Error)?.message ?? error);
  const ksp = code.startsWith("E_") ? code : (STORAGE_KSP[code] ?? "E_INTERNAL");
  let err;
  try {
    err = kspError(ksp, code.startsWith("E_") ? message : `storage: ${message}`);
  } catch {
    err = kspError("E_INTERNAL", `storage: ${message}`); // a code M4 does not list
  }
  return failWith(err);
}

export class UsageService {
  readonly usage: UsageRecorder;
  readonly samples: TelemetryQueue<StatusSampleRow>;
  readonly sampler: StatusSampler;
  readonly #storage: UsageStorage;
  readonly #options: UsageServiceOptions;
  readonly #now: () => number;
  #expiryTimer: ReturnType<typeof setInterval> | null = null;
  #sessions: UsageSessions | null = null;
  // One watermark per agent, replaced across runtime generations. One service consumes one
  // bridge instance for its lifetime. Recreating a bridge requires replacing this service
  // after closing the old bridge; a new source instance is deliberately not auto-rebound.
  readonly #deliveries = new Map<string, { source_instance: string; sequence: number }>();

  constructor(storage: UsageStorage, options: UsageServiceOptions) {
    this.#storage = storage;
    this.#options = options;
    this.#now = options.now ?? Date.now;
    const onDrop = (stream: string) => (kind: DropKind, rows: number, _reason: string) => this.#trace("analytics.dropped", { stream, kind, rows, reason: "telemetry row dropped" });
    const batch = (name: string) => async (rows: unknown[]) => (await storage.apply(name, { rows })).result as BatchResult;
    const timing = options.batchMs === undefined ? {} : { batchMs: options.batchMs };
    this.usage = new UsageRecorder(batch("usage.append_batch"), { ...timing, onDrop: onDrop("usage_events") });
    this.samples = new TelemetryQueue(validateSampleRow, batch("status.samples.append_batch"), { ...timing, onDrop: onDrop("status_samples") });
    this.sampler = new StatusSampler(options.newId);
    const every = options.expiryJobMs ?? DAY_MS;
    if (every > 0) {
      this.#expiryTimer = setInterval(() => void this.computeExpiryEstimates(), every);
      this.#expiryTimer.unref?.();
    }
  }

  get counters(): { usage_events: TelemetryCounters; status_samples: TelemetryCounters } {
    return { usage_events: { ...this.usage.counters }, status_samples: { ...this.samples.counters } };
  }

  #trace(event: string, detail: Record<string, unknown>): void {
    try { this.#options.trace?.(event, detail); } catch { /* Observability never reaches a producer. */ }
  }

  #invalid(stream: "usage_events" | "status_samples", rows: number): void {
    const counters = stream === "usage_events" ? this.usage.counters : this.samples.counters;
    counters.recorded += rows;
    counters.invalid += rows;
    this.#trace("analytics.dropped", { stream, kind: "invalid", rows, reason: "invalid internal analytics offer" });
  }

  /** Called only after the launch owner commits an eligible host-confirmed manifest. */
  recordLaunch(manifest: Readonly<LaunchUsageManifest>): void {
    try {
      if (!validLaunchManifest(manifest)) { this.#invalid("usage_events", 2); return; }
      const common = { ts: manifest.ts, task_id: manifest.task_id, run_id: manifest.runtime_id, provider: manifest.provider, model: manifest.model };
      // Build both first: invalid metadata cannot enqueue half a malformed manifest.
      const launch = countedLaunchPromptEvent({ ...common, id: manifest.agent_launch_event_id, prompt_characters: manifest.prompt_characters });
      const scoped = countedScopedContextEvent({ ...common, id: manifest.scoped_context_event_id,
        scoped_context_characters: manifest.scoped_context_characters, context_metadata: manifest.context_metadata,
        x_tokens: manifest.x_tokens, cap_tokens: manifest.cap_tokens, selected_facts: manifest.selected_facts, excluded_facts: manifest.excluded_facts });
      this.usage.record(launch);
      this.usage.record(scoped);
    } catch {
      this.#invalid("usage_events", 2);
    }
  }

  /** Ordered post-commit historical telemetry, never an async status read or version lookup. */
  recordResolved(frame: ResolvedStatusFrame): void {
    try {
      if (!isStatusCaptureRef(frame?.ref) || !count(frame.resolved_at) || armsProblems(frame.arms).length !== 0 ||
        Object.keys(frame.arms).length === 0 || !Object.hasOwn(frame.arms, frame.shown_arm) ||
        typeof frame.delivery?.source_instance !== "string" || frame.delivery.source_instance.length === 0 ||
        !Number.isSafeInteger(frame.delivery.sequence) || frame.delivery.sequence < 1) { this.#invalid("status_samples", 1); return; }
      const previous = this.#deliveries.get(frame.ref.agent_id);
      if (previous !== undefined) {
        if (previous.source_instance !== frame.delivery.source_instance || previous.sequence > frame.delivery.sequence) { this.#invalid("status_samples", 1); return; }
        if (previous.sequence === frame.delivery.sequence) { this.samples.counters.recorded += 1; this.samples.counters.duplicates += 1; return; }
      }
      this.#deliveries.set(frame.ref.agent_id, { ...frame.delivery });
      const arms = Object.fromEntries(Object.entries(frame.arms).map(([id, view]) => [id, { ...view }])) as Record<string, StatusView>;
      const row = this.sampler.observe(frame.ref.agent_id, frame.ref, arms, frame.resolved_at);
      if (row !== null) this.samples.record({ ...row, generation: { ...frame.ref } });
    } catch {
      this.#invalid("status_samples", 1);
    }
  }

  /**
   * `usage.record`: never fails the caller. A hook-role caller speaks for one task: its body's
   * task_id defaults to the token's, and a body naming another task is dropped and counted.
   */
  record(body: Record<string, unknown>, binding: RuntimeBinding | null = null): void {
    if (binding !== null) {
      const task = body["task_id"] ?? binding.task_id;
      if (task !== binding.task_id) {
        this.usage.counters.recorded += 1;
        this.usage.counters.invalid += 1;
        this.#trace("analytics.dropped", { stream: "usage_events", kind: "invalid", rows: 1, reason: "task_id is not the runtime token's task" });
        return;
      }
      body = { ...body, task_id: task };
    }
    this.usage.record(body);
  }

  /** The coordinator calls this whenever it re-resolves an agent's arms (AP-D5-6 section 3.1). */
  sample(agentId: string, session: { session_id: string; runtime_epoch: number } | null, arms: Record<string, StatusView>): void {
    try {
      if (armsProblems(arms).length !== 0) { this.#invalid("status_samples", 1); return; }
      const row = this.sampler.observe(agentId, session, arms, this.#now());
      if (row !== null) this.samples.record(row);
    } catch {
      this.#invalid("status_samples", 1);
    }
  }

  async query(body: Record<string, unknown>): Promise<UsageQueryResult> {
    try {
      return await this.#storage.query<UsageQueryResult>("usage.query", body);
    } catch (error) {
      return mapped(error);
    }
  }

  /** `usage.sessions` (KAI-127): built on first use, so a daemon that never opens the page pays nothing. */
  async sessions(body: Record<string, unknown>): Promise<UsageSessionsResult> {
    try {
      this.#sessions ??= new UsageSessions(this.#storage, this.#options.sessions ?? {});
      return await this.#sessions.query(body);
    } catch (error) {
      return mapped(error);
    }
  }

  /** `status.feedback`: one user mark. Unlike telemetry, a refused mark answers with its error. */
  async feedback(body: Record<string, unknown>): Promise<{ feedback_id: string; observation_cursor: string | null }> {
    const parsed = parseStatusMark(body);
    if (!parsed.ok) return failWith(kspError("E_INVALID_ARGUMENT", parsed.problem));
    const mark = structuredClone(parsed.mark);
    const agentId = mark.agent_id;
    if (this.#options.captureStatus !== undefined) {
      try {
        const capture = await this.#options.captureStatus(agentId);
        if (capture === null) return failWith(kspError("E_NOT_FOUND", "the agent has no resolvable status"));
        const frame = capture.resolved;
        const stamp = { ref: { ...frame.ref }, session_revision: frame.session_revision,
          observation_cursor: frame.observation_cursor, input_stamp: frame.input_stamp };
        if (!isStatusCaptureStamp(stamp) || stamp.ref.agent_id !== agentId || !count(frame.resolved_at) ||
          armsProblems(frame.arms).length !== 0 || Object.keys(frame.arms).length === 0 || !Object.hasOwn(frame.arms, frame.shown_arm) ||
          (capture.provider_version !== null && !isUsageName(capture.provider_version))) return failWith(kspError("E_INTERNAL", "invalid internal status capture"));
        const input = feedbackInput(mark, { id: this.#options.newId(), ts: frame.resolved_at, shown_arm: frame.shown_arm,
          arms: structuredClone(frame.arms), provider_version: capture.provider_version });
        input.capture = stamp;
        const recorded = (await this.#storage.apply("status.feedback.append", input)).result as { feedback_id: string; observation_cursor: string | null };
        return { feedback_id: recorded.feedback_id, observation_cursor: recorded.observation_cursor };
      } catch (error) { return mapped(error); }
    }
    // Compatibility for existing standalone unit consumers. Production injects captureStatus.
    const input = feedbackInput(mark, {
      id: this.#options.newId(),
      ts: this.#now(),
      shown_arm: this.#options.displayArm ?? "control",
      arms: this.#options.arms?.(agentId) ?? {},
      provider_version: this.#options.providerVersion?.(agentId) ?? null,
    });
    try {
      const recorded = (await this.#storage.apply("status.feedback.append", input)).result as { feedback_id: string; observation_cursor: string | null };
      return { feedback_id: recorded.feedback_id, observation_cursor: recorded.observation_cursor };
    } catch (error) {
      return mapped(error);
    }
  }

  /** S2's daily job. A failure is traced and never thrown: the adaptive arm keeps its last value. */
  async computeExpiryEstimates(now: number = this.#now()): Promise<number> {
    try {
      const rows = (await this.#storage.apply("status.expiry_estimates.compute", { now })).result as unknown[];
      this.#trace("analytics.expiry_estimates", { rows: rows.length });
      return rows.length;
    } catch {
      this.#trace("analytics.expiry_estimates_failed", { reason: "expiry estimate write failed" });
      return 0;
    }
  }

  /** Flushes both queues before storage closes. */
  async close(): Promise<void> {
    if (this.#expiryTimer !== null) clearInterval(this.#expiryTimer);
    this.#expiryTimer = null;
    await Promise.all([this.usage.close(), this.samples.close()]);
  }
}
