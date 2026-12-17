// M11 section 4 / P6: the run engine. A run row is inserted `running` before the engine sees
// it; the engine generates in the background, at most MAX_CONCURRENT_RUNS at once, yielding
// between steps (P3 priority), and records completed, failed, or interrupted. It never holds
// the writer while generating: reads go to the reader worker and each phase change is one
// short apply.
import { setImmediate as yieldTurn } from "node:timers/promises";
import type { ArtifactSink } from "./artifacts.js";
import { generate as defaultGenerate, type GenerateContext, type ReportDocument } from "./generate.js";
import type { FinishArgs } from "./module.js";
import { renderMarkdown } from "./render.js";
import { ERROR_MAX, MAX_CONCURRENT_RUNS, type ReportKind, type ReportRow } from "./types.js";

export interface EngineStorage {
  apply(name: string, args: unknown): Promise<unknown>;
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

export interface EngineOptions {
  storage: EngineStorage;
  sink: ArtifactSink;
  /** `benchmarks/results` of a Kairos checkout, when one is known. */
  resultsRoot: () => string | null;
  kairosCommit: string | null;
  transcripts: GenerateContext["transcripts"];
  now?: () => number;
  trace?: (event: string, detail: Record<string, unknown>) => void;
  maxConcurrent?: number;
  /** Test seam: replaces the generator (for example, to slow it down). */
  generate?: (ctx: GenerateContext) => Promise<ReportDocument>;
}

const abortError = (signal: AbortSignal): boolean => signal.aborted;

export class ReportEngine {
  readonly #o: EngineOptions;
  readonly #active = new Map<string, AbortController>();
  readonly #queue: ReportRow[] = [];
  readonly #idle = new Set<() => void>();
  #running = 0;
  #closed = false;

  constructor(options: EngineOptions) {
    this.#o = options;
  }

  get busy(): number {
    return this.#running + this.#queue.length;
  }

  /** Starts (or queues) a run whose `running` row is already committed. */
  submit(row: ReportRow): void {
    if (this.#closed || this.#active.has(row.id) || this.#queue.some((r) => r.id === row.id)) return;
    this.#queue.push(row);
    this.#pump();
  }

  /** Aborts a run. Returns false when the engine does not hold it. */
  cancel(id: string): boolean {
    const queued = this.#queue.findIndex((r) => r.id === id);
    if (queued >= 0) {
      this.#queue.splice(queued, 1);
      this.#settle();
      return true;
    }
    const controller = this.#active.get(id);
    if (controller === undefined) return false;
    controller.abort(new Error("cancelled"));
    return true;
  }

  /** Resolves when no run is queued or running. */
  idle(): Promise<void> {
    if (this.busy === 0) return Promise.resolve();
    return new Promise((resolve) => this.#idle.add(resolve));
  }

  /** Aborts every run; their rows end `interrupted` (coordinator stopping). */
  async close(): Promise<void> {
    this.#closed = true;
    const queued = this.#queue.splice(0);
    for (const row of queued) await this.#finish(row.id, "interrupted", "coordinator stopped", null);
    for (const c of this.#active.values()) c.abort(new Error("coordinator stopped"));
    await this.idle();
  }

  #settle(): void {
    if (this.busy !== 0) return;
    for (const resolve of this.#idle) resolve();
    this.#idle.clear();
  }

  #pump(): void {
    const limit = this.#o.maxConcurrent ?? MAX_CONCURRENT_RUNS;
    while (this.#running < limit && this.#queue.length > 0) {
      const row = this.#queue.shift() as ReportRow;
      this.#running += 1;
      void this.#execute(row).finally(() => {
        this.#running -= 1;
        this.#active.delete(row.id);
        this.#pump();
        this.#settle();
      });
    }
  }

  async #finish(id: string, phase: FinishArgs["phase"], message: string, error: string | null, extra: Partial<FinishArgs> = {}): Promise<void> {
    const args: FinishArgs = { id, phase, message, error, artifact_path: null, artifact_sha256: null, artifact_bytes: null, data_sha256: null, provenance_json: null, ...extra };
    try {
      await this.#o.storage.apply("reports.finish", args);
    } catch (e) {
      this.#o.trace?.("report.finish_failed", { report_id: id, phase, message: String((e as Error)?.message ?? e).slice(0, 300) });
    }
  }

  async #execute(row: ReportRow): Promise<void> {
    const controller = new AbortController();
    this.#active.set(row.id, controller);
    const signal = controller.signal;
    const now = this.#o.now ?? Date.now;
    const started = now();
    const trace = this.#o.trace ?? (() => {});
    const progress = async (message: string): Promise<void> => {
      signal.throwIfAborted();
      await this.#o.storage.apply("reports.progress", { id: row.id, message }).catch(() => undefined);
    };
    try {
      await yieldTurn();
      await progress("generating");
      const ctx: GenerateContext = {
        id: row.id,
        kind: row.kind as ReportKind,
        scope: { type: row.scope_type, id: row.scope_id },
        period: { from: row.period_from ?? 0, to: row.period_to ?? now() },
        params: JSON.parse(row.params_json) as Record<string, string | number | boolean>,
        signal,
        now,
        query: (name, params) => this.#o.storage.query(name, params),
        resultsRoot: this.#o.resultsRoot(),
        kairosCommit: this.#o.kairosCommit,
        transcripts: this.#o.transcripts,
        pause: async () => {
          await yieldTurn();
          signal.throwIfAborted();
        },
        progress,
      };
      const doc = await (this.#o.generate ?? defaultGenerate)(ctx);
      signal.throwIfAborted();
      const json = `${JSON.stringify(doc, null, 2)}\n`;
      const markdown = renderMarkdown(doc);
      await yieldTurn();
      signal.throwIfAborted();
      const artifact = await this.#o.sink.write(row.id, now(), markdown, json);
      await this.#finish(row.id, "completed", "completed", null, {
        artifact_path: artifact.path,
        artifact_sha256: artifact.sha256,
        artifact_bytes: artifact.bytes,
        data_sha256: artifact.data_sha256,
        provenance_json: JSON.stringify(doc.provenance),
      });
      trace("report.completed", { report_id: row.id, kind: row.kind, ms: now() - started });
    } catch (e) {
      if (abortError(signal)) {
        const reason = String((signal.reason as Error)?.message ?? "cancelled");
        // A cancel command already recorded `interrupted`; this write is then a no-op.
        await this.#finish(row.id, "interrupted", reason, null);
        trace("report.interrupted", { report_id: row.id, kind: row.kind, reason });
        return;
      }
      const err = e as Error;
      const text = `${err?.name ?? "Error"}: ${err?.message ?? String(e)}\n${err?.stack ?? ""}`.slice(0, ERROR_MAX);
      await this.#finish(row.id, "failed", "failed", text);
      trace("report.failed", { report_id: row.id, kind: row.kind, message: String(err?.message ?? e).slice(0, 300) });
    }
  }
}
