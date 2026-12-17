// Ordered optional telemetry, driven only by existing resolver/lifecycle callbacks. No timer.
import { randomUUID } from "node:crypto";
import { offerStatus, statusGenerationId, type ResolvedStatusFrame, type RuntimeProviderVersion,
  type RuntimeStatusRef, type StatusAnalyticsCapture, type StatusGenerationKey, type StatusInvalidation,
  type StatusInvalidationReason, type StatusResolverSource } from "./status-source.js";

export type StatusBridgeDrop = "overflow" | "closed" | "capture_failed" | "notification_failed" | "duplicate_notice" | "superseded_hint";
export interface StatusAnalyticsBridgeOptions {
  source: StatusResolverSource;
  providerVersion: RuntimeProviderVersion;
  recordResolved(frame: ResolvedStatusFrame): void;
  /** Inject the EXISTING telemetry capacity; this module defines no new threshold. */
  pendingCapacity: number;
  dropped?: (reason: StatusBridgeDrop, count: number) => void;
  sourceInstance?: string;
  now?: () => number;
}

type HintJob = { key: StatusGenerationKey; superseded: boolean };
type Job = { frame: ResolvedStatusFrame } | HintJob;
type Due = { key: StatusGenerationKey; at: number };

export class StatusAnalyticsBridge {
  readonly #options: StatusAnalyticsBridgeOptions;
  readonly #instance: string;
  readonly #now: () => number;
  readonly #jobs: Job[] = [];
  readonly #queuedKeys = new Set<string>();
  readonly #due = new Map<string, Due>();
  readonly #seen = new Map<string, number>();
  #activeHint: HintJob | null = null;
  #sequence = 0;
  #running = false;
  #closed = false;
  #work: Promise<void> = Promise.resolve();

  constructor(options: StatusAnalyticsBridgeOptions) {
    if (!Number.isSafeInteger(options.pendingCapacity) || options.pendingCapacity < 1) throw new Error("status bridge requires the existing bounded telemetry capacity");
    this.#options = options;
    this.#instance = options.sourceInstance ?? randomUUID();
    this.#now = options.now ?? Date.now;
  }

  /** Passive explicit feedback. Only the feedback writer checks freshness after this await. */
  readonly captureStatus = async (agentId: string): Promise<StatusAnalyticsCapture | null> => {
    const resolved = await this.#options.source.captureResolved(agentId);
    if (resolved === null) return null;
    const provider_version = await this.#options.providerVersion(resolved.ref);
    if (provider_version !== null && typeof provider_version !== "string") throw new Error("invalid recorded provider version");
    return Object.freeze({ resolved, provider_version });
  };

  /** Existing evaluations may reveal an expiry; public response semantics stay with the sink. */
  readonly resolved = (frame: ResolvedStatusFrame): void => {
    if (this.#closed) { this.#drop("closed"); return; }
    const origin = JSON.stringify([frame.ref.agent_id, frame.delivery.source_instance]);
    const previous = this.#seen.get(origin);
    if (previous !== undefined && previous >= frame.delivery.sequence) { this.#drop("duplicate_notice"); return; }
    this.#seen.delete(origin);
    this.#seen.set(origin, frame.delivery.sequence);
    if (this.#seen.size > this.#options.pendingCapacity) this.#seen.delete(this.#seen.keys().next().value!);
    // An invalidation is not a captured historical frame. Its eventual read can already
    // include these direct commits; publishing it ahead of them would fabricate a reversal.
    if (this.#activeHint !== null && matchesGeneration(this.#activeHint.key, frame.ref)) this.#activeHint.superseded = true;
    for (const job of this.#jobs) if ("key" in job && matchesGeneration(job.key, frame.ref)) job.superseded = true;
    this.#enqueue({ frame });
    this.#evaluateDue(frame.resolved_at, statusGenerationId(frame.ref));
  };

  readonly afterCommit = (notice: StatusInvalidation): void => {
    this.invalidated(notice.ref, notice.reason);
  };

  /** A key is only an invalidation hint, never a substitute for a canonical captured ref. */
  readonly invalidated = (key: StatusGenerationKey, _reason: StatusInvalidationReason): void => {
    this.#enqueue({ key: Object.freeze({ session_id: key.session_id, runtime_epoch: key.runtime_epoch,
      ...(key.runtime_id === undefined ? {} : { runtime_id: key.runtime_id }) }), superseded: false });
    this.#evaluateDue(this.#now());
  };

  readonly recover = (refs: readonly RuntimeStatusRef[]): void => {
    for (const ref of refs) this.invalidated(ref, "adopted");
  };

  /** No independent wall clock: only an existing callback can make due work eligible. */
  #evaluateDue(at: number, evaluated?: string): void {
    for (const [id, due] of this.#due) {
      if (due.at > at) continue;
      this.#due.delete(id);
      if (id === evaluated) continue;
      this.#enqueue({ key: due.key, superseded: false });
    }
  }

  #enqueue(job: Job): void {
    if (this.#closed) { this.#drop("closed"); return; }
    if ("key" in job && this.#queuedKeys.has(statusGenerationId(job.key))) return;
    if (this.#jobs.length >= this.#options.pendingCapacity) {
      const removed = this.#jobs.shift()!;
      if ("key" in removed) this.#queuedKeys.delete(statusGenerationId(removed.key));
      this.#drop("overflow");
    }
    if ("key" in job) this.#queuedKeys.add(statusGenerationId(job.key));
    this.#jobs.push(job);
    if (this.#running) return;
    this.#running = true;
    // A microtask is not a clock/polling loop. Only work already offered is drained.
    this.#work = Promise.resolve().then(() => this.#drain());
  }

  async #drain(): Promise<void> {
    try {
      while (!this.#closed && this.#jobs.length > 0) {
        const job = this.#jobs.shift()!;
        if ("key" in job) this.#queuedKeys.delete(statusGenerationId(job.key));
        try {
          if ("key" in job) {
            this.#activeHint = job;
            if (job.superseded) { this.#drop("superseded_hint"); continue; }
          }
          const frame = "frame" in job ? job.frame : await this.#options.source.captureGeneration(job.key);
          if (this.#closed) break;
          if ("key" in job && job.superseded) { this.#drop("superseded_hint"); continue; }
          if (frame === null) continue; // Replaced generation: never rebind its hint to the new one.
          if ("key" in job && !matchesGeneration(job.key, frame.ref)) { this.#drop("capture_failed"); continue; }
          this.#trackBoundary(frame);
          // Direct frames retain offer order. A hint is eligible only if it was not
          // superseded by a same-generation direct frame; hint arrival is not commit order.
          const offered = Object.freeze({ ...frame, delivery: Object.freeze({ source_instance: this.#instance, sequence: ++this.#sequence }) });
          offerStatus(this.#options.recordResolved, offered, () => this.#drop("notification_failed"));
        } catch { this.#drop("capture_failed"); }
        finally { if (this.#activeHint === job) this.#activeHint = null; }
      }
    } finally { this.#running = false; }
  }

  #trackBoundary(frame: ResolvedStatusFrame): void {
    const key = { session_id: frame.ref.session_id, runtime_epoch: frame.ref.runtime_epoch, runtime_id: frame.ref.runtime_id };
    const id = statusGenerationId(key);
    this.#due.delete(id);
    if (frame.next_boundary_at === null) return;
    this.#due.set(id, { key: Object.freeze(key), at: frame.next_boundary_at });
    if (this.#due.size > this.#options.pendingCapacity) {
      this.#due.delete(this.#due.keys().next().value!);
      this.#drop("overflow");
    }
  }

  #drop(reason: StatusBridgeDrop, count = 1): void {
    try { this.#options.dropped?.(reason, count); } catch { /* A broken trace is not a status error. */ }
  }

  /** Diagnostics/tests may await already offered work; producers never do. */
  idle(): Promise<void> { return this.#work; }

  close(): void {
    this.#closed = true;
    if (this.#jobs.length > 0) this.#drop("closed", this.#jobs.length);
    this.#jobs.length = 0;
    this.#queuedKeys.clear();
    this.#due.clear();
    this.#seen.clear();
  }
}

function matchesGeneration(key: StatusGenerationKey, ref: RuntimeStatusRef): boolean {
  return key.session_id === ref.session_id && key.runtime_epoch === ref.runtime_epoch &&
    (key.runtime_id === undefined || key.runtime_id === ref.runtime_id);
}
