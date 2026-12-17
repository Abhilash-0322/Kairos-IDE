// A KSP v1 client over any byte transport (./transport.ts). It validates every
// received control message against its schema when it has a registry (M4
// section 4.4: "the receiver validates always") and, with `strict`, every
// message it sends, so a malformed send fails at its source. No Node built-ins:
// ./client.ts runs it on a Node socket for the CLI and tests, and the webview
// runs it on the Rust relay's channel (M13 section 9.3).
import type { Violation } from "../schema-validator.js";
import { FrameDecoder, FRAME_BINARY, BIN, concatBytes, encodeBinary, encodeControl, parseBinary, parseControlBody, type BinaryFrame } from "../pty/codec.js";
import { checkKspBinary } from "./binary-rules.js";
import type { KspRegistryCore } from "./registry-core.js";
import type { KspTransport } from "./transport.js";
import { PROTOCOL } from "./version.js";
import type { KspErr } from "./errors.js";

export type KspResponse = { v: 1; kind: "res"; id: string; type: string; ok: true; body: Record<string, unknown> } | { v: 1; kind: "res"; id: string; type: string; ok: false; error: KspErr };
export type KspEvent = { v: 1; kind: "evt"; type: string; body: Record<string, unknown> };

/** A received message that failed validation: the client records it and never passes it on as valid. */
export type ReceiveViolation = { what: string; violation: Violation | { pointer: string; keyword: string; reason: string } };

export type ClientCoreOptions<B extends Uint8Array = Uint8Array> = {
  /** Validates received messages, and sends with `strict`. Without one the client validates nothing. */
  registry?: KspRegistryCore | null;
  /** Validate every send against its schema (tests and debug builds). Needs a registry. */
  strict?: boolean;
  timeoutMs?: number;
  onBinary?: (frame: BinaryFrame<B>) => void;
  /**
   * Delivers each event as it arrives and keeps none, so a long-lived client
   * (the renderer behind the Rust relay, M13 section 9.3) holds no growing
   * event list. With it
   * set, `events` stays empty and `waitEvent` matches only events that arrive
   * after the wait starts. Without it, every event is retained in `events`.
   */
  onEvent?: (event: KspEvent) => void;
  /**
   * The `hello` response body the relay already received for this
   * connection (M13 section 9.3 rule 1). The client then never sends
   * `hello`: the relay holds the token and the client starts authenticated.
   */
  preauthenticated?: { hello: Record<string, unknown> };
};

export type HelloOptions = {
  token: string;
  role?: string;
  capabilities?: string[];
  protocol?: { major: number; minor: number };
  client?: { name: string; version: string };
  /** Extra top-level fields, as a later-major client might send (M4-C4, M4-C12). */
  extra?: Record<string, unknown>;
};

const utf8 = new TextEncoder();

function closedError(): Error {
  return Object.assign(new Error("connection closed"), { code: "ECLOSED" });
}

export class KspClientCore<B extends Uint8Array = Uint8Array> {
  readonly transport: KspTransport;
  readonly events: KspEvent[] = [];
  readonly binaries: BinaryFrame<B>[] = [];
  readonly violations: ReceiveViolation[] = [];
  readonly closed: Promise<void>;
  /** The relay's `hello` response body for a pre-authenticated client, else undefined. */
  readonly helloResult: Record<string, unknown> | undefined;
  /** Why the transport closed, when it said (the relay's closed reason, M13 section 9.3 rule 7). */
  closeReason: string | undefined;
  private readonly registry: KspRegistryCore | null;
  private readonly strict: boolean;
  private readonly timeoutMs: number;
  private readonly onBinary: ((frame: BinaryFrame<B>) => void) | undefined;
  private readonly onEvent: ((event: KspEvent) => void) | undefined;
  private readonly pending = new Map<string, { type: string; done: (m: KspResponse) => void; fail: (e: Error) => void }>();
  private readonly waiters: { match: (e: KspEvent) => boolean; done: (e: KspEvent) => void }[] = [];
  private readonly decoder = new FrameDecoder();
  private next = 1;

  /** Starts a client on a connected transport. */
  constructor(transport: KspTransport, options: ClientCoreOptions<B> = {}) {
    this.transport = transport;
    this.registry = options.registry ?? null;
    this.strict = options.strict ?? false;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.onBinary = options.onBinary;
    this.onEvent = options.onEvent;
    this.helloResult = options.preauthenticated?.hello;
    if (this.helloResult !== undefined && this.registry !== null) {
      const violation = this.registry.validateBody("hello", "response", this.helloResult);
      if (violation !== null) this.violations.push({ what: "hello response", violation });
    }
    let resolveClosed!: () => void;
    this.closed = new Promise((resolve) => (resolveClosed = resolve));
    transport.start({
      data: (bytes) => this.receive(bytes),
      close: (reason) => {
        this.closeReason = reason;
        resolveClosed(); // Before failing requests, the order the socket client always had.
        for (const { fail } of this.pending.values()) fail(closedError());
        this.pending.clear();
      },
    });
  }

  /** A copy of a received payload that outlives the receive buffer. Node returns a `Buffer`. */
  protected copyPayload(payload: Uint8Array): B {
    return payload.slice() as B;
  }

  private receive(chunk: Uint8Array): void {
    let frames;
    try {
      frames = this.decoder.push(chunk);
    } catch (error) {
      this.violations.push({ what: "frame", violation: { pointer: "", keyword: "frame", reason: (error as Error).message } });
      this.transport.close();
      return;
    }
    for (const frame of frames) {
      if (frame.frameType === FRAME_BINARY) {
        try {
          const binary = parseBinary(frame.body);
          checkKspBinary(binary, "client");
          const copy = { ...binary, payload: this.copyPayload(binary.payload) };
          if (this.onBinary) this.onBinary(copy);
          else this.binaries.push(copy);
        } catch (error) {
          this.violations.push({ what: "binary", violation: { pointer: "", keyword: "frame", reason: (error as Error).message } });
        }
        continue;
      }
      const message = parseControlBody(frame.body);
      const envelope = message === undefined ? { pointer: "", keyword: "type", path: "$", reason: "not a JSON object" } : (this.registry?.validateEnvelope(message) ?? null);
      if (envelope !== null || message === undefined) {
        this.violations.push({ what: "envelope", violation: envelope! });
        continue;
      }
      if (message["kind"] === "res") {
        const response = message as KspResponse;
        const waiting = this.pending.get(response.id);
        if (this.registry !== null) {
          const violation = response.ok
            ? this.registry.validateBody(response.type, "response", response.body)
            : this.registry.validateErrorDetails(response.error.code, response.error.details ?? {});
          if (violation !== null && (response.ok || response.error.details !== undefined)) {
            this.violations.push({ what: `${response.type} response`, violation });
          }
        }
        if (waiting !== undefined) {
          this.pending.delete(response.id);
          if (waiting.type !== response.type) {
            this.violations.push({ what: `${response.type} response`, violation: { pointer: "/type", keyword: "const", reason: `expected echo of ${waiting.type}` } });
          }
          waiting.done(response);
        }
      } else if (message["kind"] === "evt") {
        const event = message as KspEvent;
        const row = this.registry?.lookup(event.type);
        if (row !== undefined) {
          const violation = this.registry!.validateBody(event.type, "event", event.body);
          if (violation !== null) this.violations.push({ what: `${event.type} event`, violation });
        }
        // An unknown event type is kept for inspection, as "ignored" (M4 section 4.2).
        if (this.onEvent) this.onEvent(event);
        else this.events.push(event);
        for (let i = this.waiters.length - 1; i >= 0; i -= 1) {
          const waiter = this.waiters[i]!;
          if (waiter.match(event)) {
            this.waiters.splice(i, 1);
            waiter.done(event);
          }
        }
      }
    }
  }

  private refuseInvalid(type: string, direction: "request" | "event", body: Record<string, unknown>): Error | null {
    if (!this.strict || this.registry === null) return null;
    if (direction === "request" && this.registry.lookup(type) === undefined) return null;
    const violation = this.registry.validateBody(type, direction, body);
    if (violation === null) return null;
    return new Error(direction === "request"
      ? `refusing to send an invalid ${type}: ${violation.pointer} ${violation.keyword} (${violation.reason})`
      : `refusing to send an invalid ${type}: ${violation.pointer} ${violation.keyword}`);
  }

  private expect(type: string, requestId: string, timeoutMs: number, message: string): Promise<KspResponse> {
    return new Promise((done, fail) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        fail(new Error(message));
      }, timeoutMs);
      this.pending.set(requestId, {
        type,
        done: (m) => (clearTimeout(timer), done(m)),
        fail: (e) => (clearTimeout(timer), fail(e)),
      });
    });
  }

  /** Writes bytes; when the transport refuses them, fails each request they carried with its error. */
  private send(bytes: Uint8Array, requestIds: readonly string[]): void {
    // A closed transport never answers: fail its requests now, not when their timers fire (a request
    // left waiting out its timeout keeps its caller, and a stopped kairosd, alive for that long).
    if (this.transport.closed) {
      this.refused(requestIds, closedError());
      return;
    }
    let result;
    try {
      result = this.transport.write(bytes);
    } catch (error) {
      this.refused(requestIds, error);
      return;
    }
    if (result !== undefined) result.catch((error: unknown) => this.refused(requestIds, error));
  }

  private refused(requestIds: readonly string[], error: unknown): void {
    const reason = error instanceof Error ? error : Object.assign(new Error(typeof error === "string" ? error : "write refused"), { cause: error });
    for (const id of requestIds) {
      const waiting = this.pending.get(id);
      if (waiting === undefined) continue;
      this.pending.delete(id);
      waiting.fail(reason);
    }
  }

  /** Sends a request and resolves with the whole response envelope, ok or not. */
  request(type: string, body: Record<string, unknown> = {}, { id, timeoutMs }: { id?: string; timeoutMs?: number } = {}): Promise<KspResponse> {
    const invalid = this.refuseInvalid(type, "request", body);
    if (invalid !== null) return Promise.reject(invalid);
    const requestId = id ?? String(this.next++);
    const ms = timeoutMs ?? this.timeoutMs;
    const response = this.expect(type, requestId, ms, `${type} timed out after ${ms} ms`);
    this.send(encodeControl({ v: 1, kind: "req", id: requestId, type, body }), [requestId]);
    return response;
  }

  /** Sends requests without waiting, all in one write, and resolves with every response. */
  requestBurst(items: { type: string; body: Record<string, unknown> }[]): Promise<KspResponse[]> {
    const promises: Promise<KspResponse>[] = [];
    const frames: Uint8Array[] = [];
    const ids: string[] = [];
    for (const { type, body } of items) {
      const requestId = String(this.next++);
      ids.push(requestId);
      promises.push(this.expect(type, requestId, this.timeoutMs, `${type} timed out`));
      frames.push(encodeControl({ v: 1, kind: "req", id: requestId, type, body }));
    }
    this.send(concatBytes(frames), ids);
    return Promise.all(promises);
  }

  /** Sends `hello`. Resolves with the response, ok or not. A pre-authenticated client refuses: its relay already did. */
  hello(options: HelloOptions): Promise<KspResponse> {
    if (this.helloResult !== undefined) return Promise.reject(new Error("pre-authenticated: the relay already sent hello"));
    return this.request("hello", {
      protocol: options.protocol ?? { major: PROTOCOL.major, minor: PROTOCOL.minor },
      token: options.token,
      role: options.role ?? "cli",
      capabilities: options.capabilities ?? [],
      client: options.client ?? { name: "kairos-ksp-client", version: "0.0.0" },
      ...options.extra,
    });
  }

  /** Sends a client event (such as `terminal.ack`). */
  event(type: string, body: Record<string, unknown>): void {
    const invalid = this.refuseInvalid(type, "event", body);
    if (invalid !== null) throw invalid;
    this.write(encodeControl({ v: 1, kind: "evt", type, body }));
  }

  /** Sends one `input` binary frame (M4 section 4.3). */
  input(key: { session_id: string; runtime_epoch: number }, inputSeq: number, leaseGen: number, payload: Uint8Array | string): void {
    const bytes = typeof payload === "string" ? utf8.encode(payload) : payload;
    this.write(encodeBinary({ binType: BIN.input, flags: 0, sessionId: key.session_id, runtimeEpoch: key.runtime_epoch, position: inputSeq, leaseGen, payload: bytes }));
  }

  waitEvent(match: (e: KspEvent) => boolean, ms = this.timeoutMs): Promise<KspEvent> {
    const already = this.events.find(match);
    if (already) return Promise.resolve(already);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("event wait timed out")), ms);
      this.waiters.push({ match, done: (e) => (clearTimeout(timer), resolve(e)) });
    });
  }

  /** Writes raw bytes. A refusal is dropped: no request waits on these bytes. */
  write(bytes: Uint8Array): void {
    this.send(bytes, []);
  }

  close(): void {
    this.transport.close();
  }
}
