// Production M2 model channel around M3's published worker-pool adapter.
// Terminal bytes remain opaque here and never enter diagnostics.
import {
  BIN,
  BIN_FLAG_REPLAY,
  FRAME_BINARY,
  FrameDecoder,
  LIMITS as PROTOCOL_LIMITS,
  PROTOCOL,
  SchemaRegistry,
  checkBinaryRules,
  encodeBinary,
  encodeControl,
  parseBinary,
  parseControlBody,
} from "@kairos/ksp/pty";
import { createWorkerPoolAdapter } from "@kairos/terminal-state";

const APPLIED_INTERVAL_MS = 10;
const APPLIED_BYTES = 65_536;
const SNAPSHOT_CHUNK_BYTES = 262_144;
const EXIT_PROTOCOL_FAILURE = 3;
const MAX_OPERATIONS = PROTOCOL_LIMITS.max_requests_in_flight;
const MAX_OUTPUT_ITEMS = PROTOCOL_LIMITS.max_requests_in_flight + PROTOCOL_LIMITS.max_sessions;
const MAX_QUEUED_INPUT_BYTES = PROTOCOL_LIMITS.socket_send_budget + PROTOCOL_LIMITS.control_reserve;
const SHUTDOWN_WAIT_MS = PROTOCOL_LIMITS.exit_drain_ms;
const REQUEST_TYPES = new Set(["model.hello", "model.open", "model.close", "model.snapshot", "model.ping"]);

const keyOf = (body) => `${body.session_id}/${body.runtime_epoch}`;

class FrameWriter {
  constructor(output, onPressure) {
    this.output = output;
    this.onPressure = onPressure;
    this.control = [];
    this.stream = [];
    this.waitingControl = [];
    this.waitingStream = [];
    this.waitingBytes = 0;
    this.controlBytes = 0;
    this.streamBytes = 0;
    this.active = false;
    this.activeItem = null;
    this.closed = false;
    this.idleWaiters = new Set();
  }

  write(frame, { control = false, budgetBytes = frame.length } = {}) {
    if (this.closed) return Promise.reject(new Error("model output is closed"));
    if (this.pendingItems >= MAX_OUTPUT_ITEMS) return Promise.reject(new Error("model output item budget exceeded"));
    const limit = control ? PROTOCOL_LIMITS.control_reserve : PROTOCOL_LIMITS.socket_send_budget;
    if (budgetBytes > limit) return Promise.reject(new Error("model output frame exceeds its budget"));
    return new Promise((resolve, reject) => {
      const item = { frame, budgetBytes, control, resolve, reject };
      const used = control ? this.controlBytes : this.streamBytes;
      if (used + budgetBytes <= limit) {
        this.admit(item);
      } else if (this.waitingBytes + budgetBytes <= PROTOCOL_LIMITS.control_reserve) {
        if (control) this.waitingControl.push(item);
        else this.waitingStream.push(item);
        this.waitingBytes += budgetBytes;
      } else {
        reject(new Error("model output backpressure budget exceeded"));
        return;
      }
      this.onPressure();
      this.pump();
    });
  }

  admit(item) {
    if (item.control) {
      this.control.push(item);
      this.controlBytes += item.budgetBytes;
    } else {
      this.stream.push(item);
      this.streamBytes += item.budgetBytes;
    }
  }

  admitWaiters() {
    for (const [waiting, control, limit] of [
      [this.waitingControl, true, PROTOCOL_LIMITS.control_reserve],
      [this.waitingStream, false, PROTOCOL_LIMITS.socket_send_budget],
    ]) {
      for (;;) {
        const item = waiting[0];
        const used = control ? this.controlBytes : this.streamBytes;
        if (item === undefined || used + item.budgetBytes > limit) break;
        waiting.shift();
        this.waitingBytes -= item.budgetBytes;
        this.admit(item);
      }
    }
  }

  pump() {
    if (this.active || this.closed) return;
    const item = this.control.shift() ?? this.stream.shift();
    if (item === undefined) {
      for (const resolve of this.idleWaiters) resolve(true);
      this.idleWaiters.clear();
      return;
    }
    this.active = true;
    this.activeItem = item;
    let settled = false;
    const done = (error) => {
      if (settled) return;
      settled = true;
      this.active = false;
      this.activeItem = null;
      if (item.control) this.controlBytes -= item.budgetBytes;
      else this.streamBytes -= item.budgetBytes;
      if (error) item.reject(error);
      else item.resolve();
      this.admitWaiters();
      this.onPressure();
      this.pump();
    };
    try {
      this.output.write(item.frame, done);
    } catch (error) {
      done(error);
    }
  }

  get pendingItems() {
    return this.control.length + this.stream.length + this.waitingControl.length + this.waitingStream.length + (this.active ? 1 : 0);
  }

  get pressured() {
    return this.pendingItems >= MAX_OPERATIONS
      || this.waitingBytes > 0
      || this.controlBytes + this.streamBytes >= PROTOCOL_LIMITS.socket_send_budget;
  }

  async drainWithin(timeoutMs) {
    if (!this.active && this.control.length === 0 && this.stream.length === 0 && this.waitingBytes === 0) return true;
    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      return await Promise.race([
        new Promise((resolve) => this.idleWaiters.add(resolve)),
        deadline,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  cancel() {
    if (this.closed) return;
    this.closed = true;
    const error = new Error("model output cancelled during shutdown");
    for (const item of [...this.control, ...this.stream, ...this.waitingControl, ...this.waitingStream]) item.reject(error);
    this.control = [];
    this.stream = [];
    this.waitingControl = [];
    this.waitingStream = [];
    this.waitingBytes = 0;
    this.controlBytes = this.activeItem?.control ? this.activeItem.budgetBytes : 0;
    this.streamBytes = this.activeItem !== null && !this.activeItem.control ? this.activeItem.budgetBytes : 0;
    for (const resolve of this.idleWaiters) resolve(false);
    this.idleWaiters.clear();
    this.output.destroy?.(error);
    this.onPressure();
  }
}

export class TerminalModelProcess {
  constructor({ input, output, diagnostics, createAdapter = createWorkerPoolAdapter }) {
    this.input = input;
    this.diagnostics = diagnostics;
    this.createAdapter = createAdapter;
    this.decoder = new FrameDecoder();
    this.writer = new FrameWriter(output, () => this.reviewInput());
    this.output = output;
    this.adapter = null;
    this.initializingAdapter = null;
    this.adapterTerminations = new WeakMap();
    this.initializing = false;
    this.sessions = new Map();
    this.operations = new Set();
    this.operationBytes = 0;
    this.frameQueue = [];
    this.queuedFrameBytes = 0;
    this.accepting = true;
    this.inputPaused = false;
    this.snapshotTail = Promise.resolve();
    this.finishing = false;
    this.exitCode = 0;
    this.resolveCompletion = null;
    this.completion = new Promise((resolve) => {
      this.resolveCompletion = resolve;
    });
  }

  start() {
    this.input.on("data", (chunk) => this.onData(Buffer.from(chunk)));
    this.input.once("end", () => {
      if (this.decoder.buffered !== 0) {
        this.fail("truncated frame");
      } else {
        void this.finish(0);
      }
    });
    this.input.once("error", () => this.fail("input failure"));
    this.output.once?.("error", () => this.fail("output failure"));
    this.diagnostics.on?.("error", () => {});
    return this.completion;
  }

  onData(chunk) {
    if (!this.accepting) return;
    if (chunk.length > MAX_QUEUED_INPUT_BYTES - this.queuedFrameBytes) {
      this.fail("input backpressure budget exceeded");
      return;
    }
    try {
      for (const frame of this.decoder.push(chunk)) {
        if (!this.accepting) break;
        const bytes = frame.body.length + 8;
        if (this.queuedFrameBytes + bytes > MAX_QUEUED_INPUT_BYTES) {
          this.fail("input backpressure budget exceeded");
          break;
        }
        this.frameQueue.push({ frame, bytes });
        this.queuedFrameBytes += bytes;
        this.drainFrames();
      }
    } catch {
      this.fail("protocol failure");
    }
  }

  drainFrames() {
    while (this.accepting && this.frameQueue.length > 0 && this.operations.size < MAX_OPERATIONS) {
      const next = this.frameQueue[0];
      if (this.operations.size > 0 && this.operationBytes + next.bytes > PROTOCOL_LIMITS.socket_send_budget) break;
      this.frameQueue.shift();
      this.queuedFrameBytes -= next.bytes;
      try {
        if (next.frame.frameType === FRAME_BINARY) {
          const binary = parseBinary(next.frame.body);
          checkBinaryRules(binary, [BIN.model_feed]);
          this.track(this.onFeed(binary), next.bytes);
        } else {
          this.onControl(parseControlBody(next.frame.body), next.bytes);
        }
      } catch {
        this.fail("protocol failure");
      }
    }
    this.reviewInput();
  }

  reviewInput() {
    if (!this.accepting) return;
    const shouldPause = this.frameQueue.length > 0
      || this.operations.size >= MAX_OPERATIONS
      || this.operationBytes >= PROTOCOL_LIMITS.socket_send_budget
      || this.writer.pressured;
    if (shouldPause && !this.inputPaused) {
      this.inputPaused = true;
      this.input.pause();
    } else if (!shouldPause && this.inputPaused) {
      this.inputPaused = false;
      this.input.resume();
    }
  }

  onControl(message, bytes) {
    if (message === undefined || this.schemas.validate("envelope.schema.json#/$defs/Envelope", message) !== null) {
      this.fail("invalid envelope");
      return;
    }
    if (message.kind === "req") {
      this.track(this.onRequest(message), bytes);
      return;
    }
    if (message.kind !== "evt") {
      this.fail("unexpected response envelope");
      return;
    }
    const type = message.type;
    if (type !== "model.resize") return;
    const schemaError = this.schemas.validate("model.schema.json#/$defs/model.resize", message.body);
    if (schemaError !== null) {
      this.fail("invalid model.resize");
      return;
    }
    this.track(this.onResize(message.body), bytes);
  }

  get schemas() {
    this._schemas ??= new SchemaRegistry();
    return this._schemas;
  }

  track(operation, bytes) {
    this.operations.add(operation);
    this.operationBytes += bytes;
    operation.then(
      () => {
        this.operations.delete(operation);
        this.operationBytes -= bytes;
        this.drainFrames();
      },
      () => {
        this.operations.delete(operation);
        this.operationBytes -= bytes;
        this.fail("model operation failure");
      },
    );
  }

  async onRequest(message) {
    const { id, type, body } = message;
    if (!REQUEST_TYPES.has(type)) {
      await this.respondError(id, type, "E_UNKNOWN_TYPE", `unknown request type ${type}`, false);
      return;
    }
    const schemaError = this.schemas.validate(`model.schema.json#/$defs/${type}`, body);
    if (schemaError !== null) {
      await this.respondError(id, type, "E_SCHEMA", schemaError, false);
      return;
    }
    try {
      switch (type) {
        case "model.hello":
          await this.onHello(id, body);
          return;
        case "model.open":
          await this.onOpen(id, body);
          return;
        case "model.close":
          await this.onClose(id, body);
          return;
        case "model.snapshot":
          await this.onSnapshot(id, body);
          return;
        case "model.ping":
          if (this.adapter === null) throw modelError("E_MODEL_UNAVAILABLE", "model is not initialized", true);
          await this.respond(id, type, {});
          return;
      }
    } catch (error) {
      const normalized = normalizeError(error);
      await this.respondError(id, type, normalized.code, normalized.message, normalized.retryable, normalized.details);
    }
  }

  async onHello(id, body) {
    if (body.protocol.major !== PROTOCOL.major) {
      await this.respondError(id, "model.hello", "E_PROTOCOL_MAJOR", `protocol major ${body.protocol.major} is unsupported`, false);
      return;
    }
    if (!Number.isInteger(body.workers) || body.workers < 1 || body.workers > 4) {
      await this.respondError(id, "model.hello", "E_INVALID_ARGUMENT", "workers must be an integer from 1 to 4", false);
      return;
    }
    if (this.adapter !== null || this.initializing) {
      await this.respondError(id, "model.hello", "E_INVALID_ARGUMENT", "model.hello was already accepted", false);
      return;
    }
    this.initializing = true;
    let adapter = null;
    try {
      adapter = this.createAdapter({ workers: body.workers });
      this.initializingAdapter = adapter;
      const selfTest = await adapter.selfTestAsync();
      if (!selfTest.ok) throw modelError("E_MODEL_UNAVAILABLE", "terminal engine self-test failed", false);
    } catch (error) {
      await completesWithin(this.terminateAdapter(adapter), SHUTDOWN_WAIT_MS);
      if (this.initializingAdapter === adapter) this.initializingAdapter = null;
      throw error;
    } finally {
      this.initializing = false;
    }
    this.adapter = adapter;
    this.initializingAdapter = null;
    await this.respond(id, "model.hello", {
      pid: process.pid,
      engine: { name: adapter.engine.name, version: adapter.engine.version },
      capabilities: [],
    });
  }

  async onOpen(id, body) {
    const adapter = this.requireAdapter();
    const key = keyOf(body);
    if (this.sessions.has(key)) {
      throw modelError("E_SPAWN_CONFLICT", "model key is already open", false);
    }
    const model = adapter.open({
      cols: body.cols,
      rows: body.rows,
      firstSeq: body.first_seq,
      fidelity: body.fidelity,
      scrollbackLines: body.scrollback_lines,
      palette: body.palette,
      key: { session_id: body.session_id, runtime_epoch: body.runtime_epoch },
    });
    const session = {
      key: { session_id: body.session_id, runtime_epoch: body.runtime_epoch },
      model,
      appliedSeq: body.first_seq - 1,
      reportedSeq: body.first_seq - 1,
      appliedBytes: 0,
      appliedTimer: null,
      fidelity: body.fidelity,
      closing: false,
      accepted: Promise.resolve(),
      replySubscription: null,
    };
    session.replySubscription = model.onReply((bytes, afterSeq) => {
      const payload = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const frame = encodeBinary({
        binType: BIN.model_reply,
        flags: 0,
        sessionId: session.key.session_id,
        runtimeEpoch: session.key.runtime_epoch,
        position: afterSeq,
        leaseGen: 0,
        payload,
      });
      void this.writer.write(frame, { budgetBytes: payload.length }).catch(() => this.fail("output failure"));
    });
    this.sessions.set(key, session);
    await this.respond(id, "model.open", {});
  }

  async onClose(id, body) {
    this.requireAdapter();
    const session = this.sessions.get(keyOf(body));
    if (session !== undefined) {
      session.closing = true;
      await session.accepted;
      this.closeSession(session);
    }
    await this.respond(id, "model.close", {});
  }

  onFeed(binary) {
    const session = this.sessions.get(`${binary.sessionId}/${binary.runtimeEpoch}`);
    if (session === undefined || session.closing) return Promise.resolve();
    return this.applyToSession(session, {
      kind: "output",
      seq: binary.position,
      bytes: binary.payload,
      replay: (binary.flags & BIN_FLAG_REPLAY) !== 0,
    }, binary.payload.length);
  }

  onResize(body) {
    const session = this.sessions.get(keyOf(body));
    if (session === undefined || session.closing) return Promise.resolve();
    return this.applyToSession(session, { kind: "resize", seq: body.seq, cols: body.cols, rows: body.rows }, 1);
  }

  applyToSession(session, event, bytes) {
    const operation = session.accepted.then(async () => {
      await session.model.apply(event);
      this.markApplied(session, event.seq, bytes);
    });
    session.accepted = operation.catch(() => undefined);
    return operation;
  }

  markApplied(session, seq, bytes) {
    session.appliedSeq = seq;
    session.appliedBytes += bytes;
    const status = session.model.status();
    if (status.fidelity !== session.fidelity) {
      session.fidelity = status.fidelity;
      void this.event("model.status", { ...session.key, fidelity: status.fidelity, reason: "terminal adapter status changed" })
        .catch(() => this.fail("output failure"));
    }
    if (session.appliedBytes >= APPLIED_BYTES) {
      this.flushApplied(session);
    } else if (session.appliedTimer === null) {
      session.appliedTimer = setTimeout(() => this.flushApplied(session), APPLIED_INTERVAL_MS);
    }
  }

  flushApplied(session) {
    if (session.appliedTimer !== null) {
      clearTimeout(session.appliedTimer);
      session.appliedTimer = null;
    }
    if (session.reportedSeq >= session.appliedSeq || !this.sessions.has(keyOf(session.key))) return;
    session.reportedSeq = session.appliedSeq;
    session.appliedBytes = 0;
    void this.event("model.applied", { ...session.key, through_seq: session.reportedSeq })
      .catch(() => this.fail("output failure"));
  }

  async onSnapshot(id, body) {
    const previous = this.snapshotTail;
    let release;
    this.snapshotTail = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      await this.captureSnapshot(id, body);
    } finally {
      release();
    }
  }

  async captureSnapshot(id, body) {
    const session = this.sessions.get(keyOf(body));
    if (session === undefined) {
      throw modelError("E_MODEL_UNAVAILABLE", "model key is not open", false);
    }
    await session.accepted;
    const result = await session.model.snapshot({ maxBytes: body.max_bytes, waitMs: body.wait_ms });
    if (!result.ok) {
      await this.respondError(id, "model.snapshot", "E_SNAPSHOT_UNFAITHFUL", "terminal snapshot was refused", result.retryable, { reason: result.reason });
      return;
    }
    const payload = Buffer.from(result.payload.buffer, result.payload.byteOffset, result.payload.byteLength);
    await this.writeControl({ v: 1, kind: "res", id, type: "model.snapshot", ok: true, body: { snapshot: result.meta } });
    for (let offset = 0, index = 0; offset < payload.length; offset += SNAPSHOT_CHUNK_BYTES, index += 1) {
      const chunk = payload.subarray(offset, offset + SNAPSHOT_CHUNK_BYTES);
      const frame = encodeBinary({
        binType: BIN.snapshot_chunk,
        flags: 0,
        sessionId: session.key.session_id,
        runtimeEpoch: session.key.runtime_epoch,
        position: index,
        leaseGen: 0,
        payload: chunk,
      });
      await this.writer.write(frame, { budgetBytes: chunk.length });
    }
  }

  requireAdapter() {
    if (this.adapter === null) throw modelError("E_MODEL_UNAVAILABLE", "model is not initialized", true);
    return this.adapter;
  }

  respond(id, type, body) {
    return this.writeControl({ v: 1, kind: "res", id, type, ok: true, body });
  }

  respondError(id, type, code, message, retryable, details) {
    const error = { code, message, retryable, ...(details === undefined ? {} : { details }) };
    return this.writeControl({ v: 1, kind: "res", id, type, ok: false, error });
  }

  event(type, body) {
    return this.writeControl({ v: 1, kind: "evt", type, body });
  }

  writeControl(message) {
    const frame = encodeControl(message);
    return this.writer.write(frame, { control: true, budgetBytes: frame.length - 8 });
  }

  closeSession(session) {
    if (session.appliedTimer !== null) clearTimeout(session.appliedTimer);
    session.replySubscription?.dispose();
    session.model.close();
    const key = keyOf(session.key);
    if (this.sessions.get(key) === session) this.sessions.delete(key);
  }

  fail(reason) {
    this.recordFailure(reason);
    this.accepting = false;
    this.frameQueue = [];
    this.queuedFrameBytes = 0;
    this.writer.cancel();
    if (this.finishing) return;
    this.input.pause();
    this.input.destroy();
    void this.finish(EXIT_PROTOCOL_FAILURE);
  }

  async finish(code) {
    this.exitCode = Math.max(this.exitCode, code);
    if (this.finishing) return this.completion;
    this.finishing = true;
    this.accepting = false;
    this.frameQueue = [];
    this.queuedFrameBytes = 0;
    this.input.pause();
    let graceful = code === 0;
    if (graceful && !(await settleWithin([...this.operations], SHUTDOWN_WAIT_MS))) {
      this.recordFailure("bounded shutdown timeout");
      graceful = false;
    }
    if (!graceful) this.writer.cancel();
    for (const session of [...this.sessions.values()]) this.closeSession(session);
    const adapters = new Set([this.adapter, this.initializingAdapter].filter((adapter) => adapter !== null));
    for (const adapter of adapters) {
      const terminated = await completesWithin(this.terminateAdapter(adapter), SHUTDOWN_WAIT_MS);
      if (!terminated) this.recordFailure("worker termination timeout");
    }
    if (!(await settleWithin([...this.operations], SHUTDOWN_WAIT_MS))) this.recordFailure("operation termination timeout");
    if (graceful && !(await this.writer.drainWithin(SHUTDOWN_WAIT_MS))) {
      this.recordFailure("output drain timeout");
      this.writer.cancel();
    }
    this.resolveCompletion(this.exitCode);
    return this.completion;
  }

  recordFailure(reason) {
    if (this.exitCode < EXIT_PROTOCOL_FAILURE) {
      try {
        this.diagnostics.write(`kairos-term: ${reason}\n`);
      } catch {
        // The host may already have closed stderr while tearing down the child.
      }
    }
    this.exitCode = EXIT_PROTOCOL_FAILURE;
  }

  terminateAdapter(adapter) {
    if (adapter === null) return Promise.resolve();
    let termination = this.adapterTerminations.get(adapter);
    if (termination === undefined) {
      termination = Promise.resolve().then(() => adapter.terminate());
      this.adapterTerminations.set(adapter, termination);
    }
    return termination;
  }
}

async function completesWithin(operation, timeoutMs) {
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([
      Promise.resolve(operation).then(() => true, () => false),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function settleWithin(operations, timeoutMs) {
  if (operations.length === 0) return true;
  return completesWithin(Promise.allSettled(operations), timeoutMs);
}

function modelError(code, message, retryable, details) {
  return Object.assign(new Error(message), { code, retryable, details });
}

function normalizeError(error) {
  const code = error?.code;
  if (["E_INVALID_ARGUMENT", "E_MODEL_UNAVAILABLE", "E_SPAWN_CONFLICT", "E_SNAPSHOT_UNFAITHFUL"].includes(code)) {
    return { code, message: error.message, retryable: error.retryable === true, details: error.details };
  }
  return { code: "E_INTERNAL", message: "terminal model operation failed", retryable: false };
}

export function runTerminalModelProcess({ input = process.stdin, output = process.stdout, diagnostics = process.stderr, createAdapter } = {}) {
  const service = new TerminalModelProcess({ input, output, diagnostics, ...(createAdapter === undefined ? {} : { createAdapter }) });
  return service.start();
}
