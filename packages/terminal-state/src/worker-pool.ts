// TerminalStateAdapter backed by a bounded pool of worker threads (M3 section
// 2, KAI-007 R6): `min(4, logical cores - 1)` workers, each session pinned to
// one worker at open. The caller's thread only posts messages, so parsing
// never runs on a control loop.
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import { ADAPTER_VERSION, createHeadlessAdapter, ENGINE, validateModelSpec, type HeadlessAdapterOptions } from "./headless-adapter.js";
import {
  TerminalStateError,
  type Disposable,
  type ModelSpec,
  type ModelStatus,
  type SelfTestResult,
  type SnapshotOptions,
  type SnapshotResult,
  type StreamEvent,
  type TerminalModel,
  type TerminalStateAdapter,
} from "./types.js";

export type WorkerPoolOptions = {
  /** Defaults to min(4, logical cores - 1), at least 1. */
  workers?: number;
  /** Passed to each worker's headless adapter (serializer choice only; test seams stay in-process). */
  contentSerializer?: HeadlessAdapterOptions["contentSerializer"];
};

export type WorkerPoolAdapter = TerminalStateAdapter & {
  readonly workers: number;
  /** Requires a round trip to a worker; use instead of selfTest() across threads. */
  selfTestAsync(): Promise<SelfTestResult>;
  terminate(): Promise<void>;
};

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };

class PooledWorker {
  readonly worker: Worker;
  private _nextReq = 1;
  private readonly _pending = new Map<number, Pending>();
  readonly replyListeners = new Map<number, Set<(bytes: Uint8Array, afterSeq: number) => void>>();
  sessions = 0;

  constructor(data: { contentSerializer?: HeadlessAdapterOptions["contentSerializer"] }) {
    this.worker = new Worker(new URL("./worker-entry.js", import.meta.url), { workerData: data });
    this.worker.unref();
    // A crashed or exited worker fails its callers explicitly; nothing waits forever (SC14).
    const failAll = (reason: string): void => {
      for (const pending of this._pending.values()) pending.reject(new TerminalStateError("E_MODEL_UNAVAILABLE", reason));
      this._pending.clear();
    };
    this.worker.on("error", (error) => failAll(`model worker failed: ${error.message}`));
    this.worker.on("exit", (code) => failAll(`model worker exited with code ${code}`));
    this.worker.on("message", (message: { reqId?: number; ok?: boolean; value?: unknown; error?: { code: string; message: string }; op?: string; id?: number; bytes?: Uint8Array; afterSeq?: number }) => {
      if (message.op === "reply") {
        for (const listener of this.replyListeners.get(message.id as number) ?? []) listener(message.bytes as Uint8Array, message.afterSeq as number);
        return;
      }
      const pending = this._pending.get(message.reqId as number);
      if (!pending) return;
      this._pending.delete(message.reqId as number);
      if (message.ok) pending.resolve(message.value);
      else pending.reject(new TerminalStateError(message.error?.code ?? "E_ENGINE", message.error?.message ?? "worker error"));
    });
  }

  request<T>(body: Record<string, unknown>): Promise<T> {
    const reqId = this._nextReq++;
    return new Promise<T>((resolve, reject) => {
      this._pending.set(reqId, { resolve: resolve as (value: unknown) => void, reject });
      this.worker.postMessage({ ...body, reqId });
    });
  }

  post(body: Record<string, unknown>): void {
    this.worker.postMessage(body);
  }
}

class PooledModel implements TerminalModel {
  private _nextSeq: number;
  private _closed = false;
  private _status: ModelStatus;
  private readonly _host: PooledWorker;
  private readonly _id: number;

  constructor(host: PooledWorker, id: number, spec: ModelSpec) {
    this._host = host;
    this._id = id;
    this._nextSeq = spec.firstSeq;
    this._status = { appliedSeq: spec.firstSeq - 1, cols: spec.cols, rows: spec.rows, fidelity: spec.fidelity, activeBuffer: "normal" };
    host.replyListeners.set(id, new Set());
    host.post({ op: "open", id, spec });
  }

  apply(event: StreamEvent): Promise<void> {
    if (this._closed) return Promise.reject(new TerminalStateError("E_CLOSED", "model is closed"));
    if (event.seq !== this._nextSeq) {
      return Promise.reject(new TerminalStateError("E_SEQ_ORDER", `expected seq ${this._nextSeq}, got ${event.seq}`));
    }
    this._nextSeq += 1;
    return this._host.request<ModelStatus>({ op: "apply", id: this._id, event }).then((status) => {
      this._status = status;
    });
  }

  snapshot(opts: SnapshotOptions): Promise<SnapshotResult> {
    if (this._closed) return Promise.reject(new TerminalStateError("E_CLOSED", "model is closed"));
    return this._host.request<SnapshotResult>({ op: "snapshot", id: this._id, opts }).then((result) => {
      if (result.ok) result.payload = new Uint8Array(result.payload);
      return result;
    });
  }

  /** The status the worker reported with the last completed apply. */
  status(): ModelStatus {
    return { ...this._status };
  }

  onReply(listener: (bytes: Uint8Array, afterSeq: number) => void): Disposable {
    const set = this._host.replyListeners.get(this._id);
    set?.add(listener);
    return { dispose: () => set?.delete(listener) };
  }

  close(): void {
    if (this._closed) return;
    this._closed = true;
    this._host.replyListeners.delete(this._id);
    this._host.sessions -= 1;
    this._host.post({ op: "close", id: this._id });
  }
}

export function defaultWorkerCount(): number {
  return Math.max(1, Math.min(4, availableParallelism() - 1));
}

export function createWorkerPoolAdapter(options: WorkerPoolOptions = {}): WorkerPoolAdapter {
  const count = options.workers ?? defaultWorkerCount();
  const pool = Array.from({ length: count }, () => new PooledWorker({ ...(options.contentSerializer ? { contentSerializer: options.contentSerializer } : {}) }));
  let nextId = 1;
  let selfTest: SelfTestResult | null = null;
  return {
    engine: { name: ENGINE.name, version: ENGINE.version, adapterVersion: ADAPTER_VERSION },
    workers: count,
    selfTest(): SelfTestResult {
      // The workers run the same pinned engine as this thread, so the
      // synchronous check runs here; selfTestAsync() also checks each worker.
      selfTest ??= createHeadlessAdapter().selfTest();
      return selfTest;
    },
    async selfTestAsync(): Promise<SelfTestResult> {
      const results = await Promise.all(pool.map((w) => w.request<SelfTestResult>({ op: "selfTest" })));
      selfTest = { ok: results.every((r) => r.ok), failed: results.flatMap((r) => r.failed) };
      return selfTest;
    },
    open(spec: ModelSpec): TerminalModel {
      validateModelSpec(spec);
      // Pin to the least-loaded worker; the session stays there for its life.
      const host = pool.reduce((best, w) => (w.sessions < best.sessions ? w : best));
      host.sessions += 1;
      return new PooledModel(host, nextId++, spec);
    },
    async terminate(): Promise<void> {
      await Promise.all(pool.map((w) => w.worker.terminate()));
    },
  };
}
