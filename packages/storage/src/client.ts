// The in-process worker API inside kairosd (M5 section 5): a MessagePort client for the writer
// and reader workers. Not a KSP surface; M4 maps its results and errors.
import { Worker } from "node:worker_threads";
import { StorageError, type WireError } from "./errors.js";
import type { BackupResult } from "./migrations.js";
import type { OpenReport, StorageOptions } from "./open.js";
import type { BackupReason, ReaderRequest, WorkerEvent, WorkerReply, WriterRequest } from "./protocol.js";
import { WRITER_QUEUE_LIMIT, type EffectiveSettings } from "./settings.js";
import type { ApplyOutcome, CommandMeta, CommandOutcome } from "./writer.js";

export interface Health {
  settings: EffectiveSettings;
  schemaVersion: number;
  lastCheckpointAt: number | null;
  connections: { readWrite: number; readOnly: number; probe: number };
  platform: string;
  queueDepth: number;
}

export interface OpenStorageOptions extends StorageOptions {
  /** Startup trace sink: storage.open, migration.backup, migration.start, migration.end, storage.ready. */
  trace?: (event: string, detail: Record<string, unknown> | undefined, at: number) => void;
  queueLimit?: number;
}

type Request = { [K in WriterRequest["call"]]: Omit<Extract<WriterRequest, { call: K }>, "id"> }[WriterRequest["call"]];

class Channel {
  readonly worker: Worker;
  readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  #next = 1;
  #dead: StorageError | null = null;

  constructor(worker: Worker) {
    this.worker = worker;
    worker.on("message", (message: WorkerReply | WorkerEvent) => {
      if ("id" in message) {
        const waiter = this.#pending.get(message.id);
        this.#pending.delete(message.id);
        if (waiter) {
          if (message.ok) {
            waiter.resolve(message.value);
          } else {
            waiter.reject(StorageError.fromWire(message.error));
          }
        }
      }
    });
    worker.on("exit", (code) => {
      this.#dead = new StorageError("S_IO", `storage worker exited with code ${code}`);
      for (const waiter of this.#pending.values()) {
        waiter.reject(this.#dead);
      }
      this.#pending.clear();
    });
  }

  get depth(): number {
    return this.#pending.size;
  }

  send(request: Record<string, unknown>): Promise<unknown> {
    if (this.#dead) {
      return Promise.reject(this.#dead);
    }
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...request, id });
    });
  }
}

function start(file: string, options: OpenStorageOptions): Promise<{ channel: Channel; report: OpenReport | undefined }> {
  const { trace, queueLimit: _limit, ...data } = options;
  const worker = new Worker(new URL(file, import.meta.url), { workerData: data });
  const channel = new Channel(worker);
  return new Promise((resolve, reject) => {
    const onMessage = (message: WorkerEvent | WorkerReply) => {
      if ("id" in message) {
        return;
      }
      if (message.type === "trace") {
        trace?.(message.event, message.detail, message.at);
      } else if (message.type === "ready") {
        worker.off("exit", onExit);
        resolve({ channel, report: message.report });
      } else {
        worker.off("message", onMessage);
        worker.off("exit", onExit);
        void worker.terminate();
        reject(StorageError.fromWire(message.error as WireError));
      }
    };
    const onExit = (code: number) => reject(new StorageError("S_IO", `storage worker exited with code ${code} during open`));
    worker.on("message", onMessage);
    worker.once("exit", onExit);
  });
}

export class Storage {
  readonly report: OpenReport;
  readonly #writer: Channel;
  readonly #reader: Channel;
  readonly #limit: number;

  constructor(writer: Channel, reader: Channel, report: OpenReport, limit: number) {
    this.#writer = writer;
    this.#reader = reader;
    this.report = report;
    this.#limit = limit;
  }

  get queueDepth(): number {
    return this.#writer.depth;
  }

  #write(request: Request): Promise<unknown> {
    // Section 3.4: a full queue answers S_QUEUE_FULL at once; it never blocks the caller.
    if (this.#writer.depth >= this.#limit) {
      return Promise.reject(new StorageError("S_QUEUE_FULL", `writer queue holds ${this.#limit} requests`));
    }
    return this.#writer.send(request);
  }

  command(name: string, args: unknown, meta: CommandMeta): Promise<CommandOutcome> {
    return this.#write({ call: "command", name, args, meta }) as Promise<CommandOutcome>;
  }

  apply(name: string, args: unknown): Promise<ApplyOutcome> {
    return this.#write({ call: "apply", name, args }) as Promise<ApplyOutcome>;
  }

  query<T = unknown>(name: string, params: unknown = {}): Promise<T> {
    const request: Omit<Extract<ReaderRequest, { call: "query" }>, "id"> = { call: "query", name, params };
    return this.#reader.send(request) as Promise<T>;
  }

  openOperations(): Promise<unknown[]> {
    return this.#write({ call: "operations.open" }) as Promise<unknown[]>;
  }

  async health(): Promise<Health> {
    const health = (await this.#write({ call: "health" })) as Omit<Health, "queueDepth">;
    return { ...health, queueDepth: this.#writer.depth };
  }

  backup(reason: BackupReason = "pre-migration"): Promise<BackupResult> {
    return this.#write({ call: "backup", reason }) as Promise<BackupResult>;
  }

  /** Drains the queue, checkpoints TRUNCATE, closes both connections. */
  async close(): Promise<void> {
    await this.#reader.send({ call: "close" });
    await this.#writer.send({ call: "close" });
    await Promise.all([this.#reader.worker.terminate(), this.#writer.worker.terminate()]);
  }
}

export async function openStorage(options: OpenStorageOptions): Promise<Storage> {
  const writer = await start("./writer-worker.js", options);
  let reader;
  try {
    reader = await start("./reader-worker.js", options);
  } catch (error) {
    await writer.channel.send({ call: "close" }).catch(() => {});
    await writer.channel.worker.terminate();
    throw error;
  }
  return new Storage(writer.channel, reader.channel, writer.report!, options.queueLimit ?? WRITER_QUEUE_LIMIT);
}
