// Fire-and-forget telemetry (M10 section 7, M5 sections 3.4 and 5.4). `record` validates and
// enqueues synchronously and never throws, blocks, or fails its caller. A bounded queue
// (10,000 events) drops the oldest on overflow. Rows leave in batches of up to 200 or after
// 250 ms, whichever comes first, one batch in flight at a time. Every dropped row is counted.
import { normalizeUsageEvent, type UsageRow } from "./event.js";

export const TELEMETRY_LIMITS = { capacity: 10_000, batchRows: 200, batchMs: 250 } as const;

/** What a sink reports for one batch: rows committed, and rows the store refused one by one. */
export interface BatchResult {
  accepted: number;
  /** Rows already stored under the same idempotency key (usage: id and revision); not drops. */
  duplicates?: number;
  dropped: { index: number; reason: string }[];
}
export type BatchSink<Row> = (rows: Row[]) => Promise<BatchResult>;

export interface TelemetryCounters {
  /** Calls to `record`. */
  recorded: number;
  /** Rows the store committed. */
  accepted: number;
  /** Rows the store already held under the same idempotency key. */
  duplicates: number;
  /** Refused before queueing: not a valid event (or the validator threw). */
  invalid: number;
  /** Dropped oldest-first because the queue was full. */
  overflow: number;
  /** Refused one by one by the store (unknown task_id, duplicate id and revision, constraint). */
  rejected: number;
  /** In a batch whose write failed as a whole (store down, queue full, injected fault). */
  write_failed: number;
}

export type DropKind = "invalid" | "overflow" | "rejected" | "write_failed";

export interface TelemetryQueueOptions {
  capacity?: number;
  batchRows?: number;
  batchMs?: number;
  /** Called once per drop decision with the number of rows; never allowed to throw into `record`. */
  onDrop?: (kind: DropKind, rows: number, reason: string) => void;
}

export type Validated<Row> = { ok: true; row: Row } | { ok: false; problems: string[] };

export class TelemetryQueue<Row> {
  readonly #validate: (input: unknown) => Validated<Row>;
  readonly #sink: BatchSink<Row>;
  readonly #capacity: number;
  readonly #batchRows: number;
  readonly #batchMs: number;
  readonly #onDrop: TelemetryQueueOptions["onDrop"];
  #items: Row[] = [];
  #head = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #flushing: Promise<void> | null = null;
  #closed = false;
  readonly counters: TelemetryCounters = { recorded: 0, accepted: 0, duplicates: 0, invalid: 0, overflow: 0, rejected: 0, write_failed: 0 };

  constructor(validate: (input: unknown) => Validated<Row>, sink: BatchSink<Row>, options: TelemetryQueueOptions = {}) {
    this.#validate = validate;
    this.#sink = sink;
    this.#capacity = options.capacity ?? TELEMETRY_LIMITS.capacity;
    this.#batchRows = options.batchRows ?? TELEMETRY_LIMITS.batchRows;
    this.#batchMs = options.batchMs ?? TELEMETRY_LIMITS.batchMs;
    this.#onDrop = options.onDrop;
  }

  /** Rows queued and not yet handed to the sink. */
  get depth(): number {
    return this.#items.length - this.#head;
  }

  #drop(kind: DropKind, rows: number, reason: string): void {
    this.counters[kind] += rows;
    try {
      this.#onDrop?.(kind, rows, reason);
    } catch {
      // A failing observer never reaches the caller.
    }
  }

  /** Validates and enqueues. Never throws, never awaits, never rejects. */
  record(input: unknown): void {
    this.counters.recorded += 1;
    let checked: Validated<Row>;
    try {
      checked = this.#validate(input);
    } catch (error) {
      this.#drop("invalid", 1, `validator threw: ${(error as Error)?.message ?? String(error)}`);
      return;
    }
    if (!checked.ok) {
      this.#drop("invalid", 1, checked.problems.join("; "));
      return;
    }
    if (this.#closed) {
      this.#drop("write_failed", 1, "the recorder is closed");
      return;
    }
    if (this.depth >= this.#capacity) {
      this.#head += 1;
      this.#drop("overflow", 1, `queue full at ${this.#capacity}`);
    }
    this.#items.push(checked.row);
    this.#schedule();
  }

  #schedule(): void {
    if (this.#flushing !== null) return;
    if (this.depth >= this.#batchRows) {
      this.#clearTimer();
      void this.flush();
    } else if (this.#timer === null) {
      this.#timer = setTimeout(() => {
        this.#timer = null;
        void this.flush();
      }, this.#batchMs);
      this.#timer.unref?.();
    }
  }

  #clearTimer(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  #take(): Row[] {
    const end = Math.min(this.#items.length, this.#head + this.#batchRows);
    const batch = this.#items.slice(this.#head, end);
    this.#head = end;
    if (this.#head > 4096 && this.#head * 2 > this.#items.length) {
      this.#items = this.#items.slice(this.#head);
      this.#head = 0;
    }
    return batch;
  }

  /** Sends everything queued, one batch at a time. Resolves when the queue is empty; never rejects. */
  flush(): Promise<void> {
    if (this.#flushing !== null) return this.#flushing;
    this.#clearTimer();
    this.#flushing = (async () => {
      while (this.depth > 0) {
        const batch = this.#take();
        try {
          const result = await this.#sink(batch);
          this.counters.accepted += result.accepted;
          this.counters.duplicates += result.duplicates ?? 0;
          if (result.dropped.length > 0) this.#drop("rejected", result.dropped.length, result.dropped.map((d) => d.reason).join("; "));
        } catch (error) {
          this.#drop("write_failed", batch.length, (error as Error)?.message ?? String(error));
        }
      }
    })().finally(() => {
      this.#flushing = null;
      if (this.depth > 0) this.#schedule();
    });
    return this.#flushing;
  }

  /** Flushes what is queued, then refuses new rows (counted as write_failed). */
  async close(): Promise<void> {
    this.#closed = true;
    await this.flush();
    this.#clearTimer();
  }
}

/** The usage.record queue: UsageEventInput in, usage_events rows out. */
export class UsageRecorder extends TelemetryQueue<UsageRow> {
  constructor(sink: BatchSink<UsageRow>, options: TelemetryQueueOptions = {}) {
    super(normalizeUsageEvent, sink, options);
  }
}
