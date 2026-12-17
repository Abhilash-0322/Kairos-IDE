// M2 section 9: supervises kairos-term, one child per host, over its stdin and
// stdout with section 4 frames. The host never parses terminal bytes; it only
// forwards feeds, replies, and snapshot chunks.
import { spawn, type ChildProcess } from "node:child_process";
import { availableParallelism } from "node:os";
import {
  BIN,
  FRAME_BINARY,
  FrameDecoder,
  LIMITS,
  PROTOCOL,
  checkBinaryRules,
  encodeControl,
  parseBinary,
  parseControlBody,
  type SchemaRegistry,
} from "@kairos/ksp/pty";
import type { Log } from "./log.js";

export type ModelState = "disabled" | "starting" | "ready" | "restarting" | "failed";

export type ModelEvents = {
  state(state: ModelState, restarts: number): void;
  ready(afterCrash: boolean): void;
  outage(): void;
  applied(keyStr: string, through: number): void;
  status(keyStr: string, fidelity: "declared" | "gap", reason: string): void;
  reply(keyStr: string, afterSeq: number, payload: Buffer): void;
  chunk(keyStr: string, index: number, payload: Buffer): void;
  writable(): void;
};

type Pending = { resolve: (body: Record<string, unknown>) => void; reject: (error: ModelError) => void; timer: NodeJS.Timeout };

export class ModelError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details: Record<string, unknown> | undefined;
  constructor(code: string, message: string, retryable: boolean, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

const BACKOFF_MS = [100, 1_000, 5_000];
const CRASH_WINDOW_MS = 60_000;
const RESET_AFTER_MS = 60_000;
const STDERR_BUDGET = 64 * 1024;

export class ModelSupervisor {
  state: ModelState;
  restarts = 0;
  private child: ChildProcess | null = null;
  private decoder = new FrameDecoder();
  private pending = new Map<string, Pending>();
  private nextId = 1;
  private crashes: number[] = [];
  private missedPings = 0;
  private pingTimer: NodeJS.Timeout | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private resetTimer: NodeJS.Timeout | null = null;
  private stderrWindowStart = 0;
  private stderrBytes = 0;
  private stopping = false;
  private readonly entry: string | null;
  private readonly nodePath: string | null;
  private readonly hostInstanceId: string;
  private readonly log: Log;
  private readonly schemas: SchemaRegistry;
  private readonly events: ModelEvents;

  constructor(
    options: { entry: string | null; nodePath: string | null; hostInstanceId: string },
    log: Log,
    schemas: SchemaRegistry,
    events: ModelEvents,
  ) {
    this.entry = options.entry;
    this.nodePath = options.nodePath;
    this.hostInstanceId = options.hostInstanceId;
    this.log = log;
    this.schemas = schemas;
    this.events = events;
    this.state = options.entry === null ? "disabled" : "starting";
  }

  get enabled(): boolean {
    return this.state !== "disabled";
  }

  /** The model pointer pauses reads only while a model is starting or ready (rule F6). */
  get holdsPointer(): boolean {
    return this.state === "starting" || this.state === "ready";
  }

  start(): void {
    if (this.state === "disabled" || this.stopping) {
      return;
    }
    this.setState(this.state === "restarting" ? "restarting" : "starting");
    const child = spawn(this.nodePath as string, [this.entry as string], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child = child;
    this.decoder = new FrameDecoder();
    this.missedPings = 0;
    child.stdin?.on("error", () => {});
    child.stdin?.on("drain", () => this.events.writable());
    child.stdout?.on("data", (chunk: Buffer) => this.onData(child, chunk));
    child.stderr?.on("data", (chunk: Buffer) => this.onStderr(chunk));
    child.on("exit", (code, signal) => this.onCrash(child, `exit code ${code} signal ${signal}`));
    child.on("error", (error) => this.onCrash(child, error.message));
    const afterCrash = this.restarts > 0;
    this.request("model.hello", { protocol: PROTOCOL, host_instance_id: this.hostInstanceId, workers: Math.max(1, Math.min(4, availableParallelism() - 1)) }, 5_000)
      .then((body) => {
        if (this.child !== child) {
          return;
        }
        this.log.write("model_ready", { pid: typeof body.pid === "number" ? body.pid : null, restarts: this.restarts });
        this.setState("ready");
        this.startPings(child);
        this.events.ready(afterCrash);
      })
      .catch(() => this.crash(child, "model.hello failed"));
  }

  private startPings(child: ChildProcess): void {
    this.stopPings();
    this.pingTimer = setInterval(() => {
      if (this.child !== child) {
        return;
      }
      if (this.missedPings >= 3) {
        this.crash(child, "three missed model.ping replies");
        return;
      }
      this.missedPings += 1;
      this.request("model.ping", {}, 30_000)
        .then(() => {
          this.missedPings = 0;
        })
        .catch(() => {});
    }, LIMITS.ping_interval_ms);
  }

  private stopPings(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private crash(child: ChildProcess, reason: string): void {
    child.kill("SIGKILL");
    this.onCrash(child, reason);
  }

  private onCrash(child: ChildProcess, reason: string): void {
    if (this.child !== child) {
      return;
    }
    this.child = null;
    this.stopPings();
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new ModelError("E_MODEL_UNAVAILABLE", "model channel closed", true));
      this.pending.delete(id);
    }
    if (this.stopping) {
      return;
    }
    const now = Date.now();
    this.crashes = this.crashes.filter((at) => now - at < CRASH_WINDOW_MS);
    this.crashes.push(now);
    this.restarts += 1;
    this.log.write("model_crash", { reason, restarts: this.restarts, recent: this.crashes.length });
    if (this.crashes.length >= 4) {
      this.setState("failed");
      this.events.outage();
      this.scheduleReset();
      return;
    }
    this.setState("restarting");
    this.events.outage();
    const delay = BACKOFF_MS[this.crashes.length - 1] ?? 5_000;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.start();
    }, delay);
  }

  private scheduleReset(): void {
    if (this.resetTimer !== null) {
      clearTimeout(this.resetTimer);
    }
    this.resetTimer = setTimeout(() => {
      this.resetTimer = null;
      this.reset("60 s in failed");
    }, RESET_AFTER_MS);
  }

  /** A full model reset (M2 section 9): cold-start kairos-term and re-open every live session. */
  reset(why: string): void {
    if (this.state !== "failed" || this.stopping) {
      return;
    }
    this.log.write("model_reset", { why });
    this.crashes = [];
    this.setState("restarting");
    this.start();
  }

  private setState(state: ModelState): void {
    if (this.state !== state) {
      this.state = state;
      this.events.state(state, this.restarts);
    }
  }

  private onStderr(chunk: Buffer): void {
    const now = Date.now();
    if (now - this.stderrWindowStart > 60_000) {
      this.stderrWindowStart = now;
      this.stderrBytes = 0;
    }
    if (this.stderrBytes >= STDERR_BUDGET) {
      return;
    }
    const allowed = chunk.subarray(0, STDERR_BUDGET - this.stderrBytes);
    this.stderrBytes += allowed.length;
    this.log.write("model_stderr", { bytes: allowed.length, text: allowed.toString("utf8").slice(0, 2_000) });
  }

  private onData(child: ChildProcess, chunk: Buffer): void {
    if (this.child !== child) {
      return;
    }
    try {
      for (const frame of this.decoder.push(chunk)) {
        if (frame.frameType === FRAME_BINARY) {
          const binary = parseBinary(frame.body);
          checkBinaryRules(binary, [BIN.model_reply, BIN.snapshot_chunk]);
          const keyStr = `${binary.sessionId}/${binary.runtimeEpoch}`;
          if (binary.binType === BIN.model_reply) {
            this.events.reply(keyStr, binary.position, binary.payload);
          } else {
            this.events.chunk(keyStr, binary.position, binary.payload);
          }
          continue;
        }
        this.onControl(parseControlBody(frame.body));
      }
    } catch (error) {
      this.crash(child, `model frame error: ${(error as Error).message}`);
    }
  }

  private onControl(message: Record<string, unknown> | undefined): void {
    if (message === undefined || this.schemas.validate("envelope.schema.json#/$defs/Envelope", message) !== null) {
      throw new Error("model sent an invalid envelope");
    }
    const body = (message.body ?? {}) as Record<string, unknown>;
    if (message.kind === "res") {
      const pending = this.pending.get(message.id as string);
      if (pending === undefined) {
        return;
      }
      this.pending.delete(message.id as string);
      clearTimeout(pending.timer);
      if (message.ok === true) {
        pending.resolve(body);
      } else {
        const error = message.error as { code: string; message: string; retryable: boolean; details?: Record<string, unknown> };
        pending.reject(new ModelError(error.code, error.message, error.retryable, error.details));
      }
      return;
    }
    if (message.kind !== "evt") {
      return;
    }
    const ref = `model.schema.json#/$defs/${message.type as string}`;
    if (!this.schemas.has(ref) || this.schemas.validate(ref, body) !== null) {
      return;
    }
    const keyStr = `${body.session_id as string}/${body.runtime_epoch as number}`;
    if (message.type === "model.applied") {
      this.events.applied(keyStr, body.through_seq as number);
    } else if (message.type === "model.status") {
      this.events.status(keyStr, body.fidelity as "declared" | "gap", String(body.reason));
    }
  }

  request(type: string, body: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    const child = this.child;
    if (child === null || child.stdin === null) {
      return Promise.reject(new ModelError("E_MODEL_UNAVAILABLE", `model is ${this.state}`, this.state === "restarting"));
    }
    const id = `h${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ModelError("E_MODEL_UNAVAILABLE", `${type} timed out`, true));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin?.write(encodeControl({ v: 1, kind: "req", id, type, body }));
    });
  }

  event(type: string, body: Record<string, unknown>): void {
    this.child?.stdin?.write(encodeControl({ v: 1, kind: "evt", type, body }));
  }

  writeFrame(frame: Buffer, payload: Buffer | null): void {
    const stdin = this.child?.stdin;
    if (stdin) {
      stdin.write(frame);
      if (payload !== null && payload.length > 0) {
        stdin.write(payload);
      }
    }
  }

  /** True while the model's stdin has room within socket_send_budget. */
  get writable(): boolean {
    const stdin = this.child?.stdin;
    return this.state === "ready" && stdin !== null && stdin !== undefined && stdin.writableLength < LIMITS.socket_send_budget;
  }

  /** Closes kairos-term's stdin and waits up to `waitMs` for it to exit. */
  stop(waitMs: number): Promise<void> {
    this.stopping = true;
    this.stopPings();
    for (const timer of [this.restartTimer, this.resetTimer]) {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
    const child = this.child;
    if (child === null) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, waitMs);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      child.stdin?.end();
    });
  }
}
