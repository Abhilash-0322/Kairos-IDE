// One terminal connection per open agent view, speaking the desktop
// bridge's port messages (apps/desktop/src/renderer/bridge/terminal.ts; M13
// section 9.3, M15 sections 3 and 5), so the view logic matches the
// desktop's. Differences for the phone:
//
// - The view never asks for the writer lease on open. The terminal is
//   read-only until the person taps Take control (strategy 4.3 item 3), and
//   an `observe` or `respond` device never asks at all.
// - The phone never resizes the Mac's terminal. Its screen is far narrower
//   than the Mac's pane, and a resize would reflow the desktop view under the
//   person sitting at it; the phone scales the Mac's grid instead.
// - Input is stop-and-wait, as on the desktop: the next frame goes only
//   after terminal.input_ack for the last, so E_INPUT_WINDOW resends in order.
//
// Closing the port closes the connection, which releases the lease (M4
// section 6.4), so leaving the agent view always returns control to the Mac.
import { LeaseAsk } from "@kairos/ksp/browser";
import { BridgeError, type TerminalKey, type TerminalPort } from "./bridge-types.js";
import type { KspConnection, LinkBinary, OpenConnection } from "./connect.js";
import { uuidv7 } from "./ids.js";

type PortMessage = Record<string, unknown>;

const MAX_INPUT_PAYLOAD = 65_536;
const INPUT_QUEUE_BYTES = 65_536;
const WINDOW_RETRY_MS = 100;

/** Delivery is asynchronous, as a MessagePort's is, so a view never re-enters itself. */
class LocalPort implements TerminalPort {
  private readonly listeners = new Set<(msg: PortMessage) => void>();
  private readonly closes = new Set<() => void>();
  private backlog: PortMessage[] = [];
  private ended = false;
  private readonly toBridge: (msg: PortMessage) => void;
  private readonly onViewClose: () => void;

  constructor(toBridge: (msg: PortMessage) => void, onViewClose: () => void) {
    this.toBridge = toBridge;
    this.onViewClose = onViewClose;
  }
  post(msg: PortMessage): void { if (!this.ended) queueMicrotask(() => { if (!this.ended) this.toBridge(msg); }); }
  postTransfer(msg: PortMessage): void { this.post(msg); }
  onMessage(listener: (msg: PortMessage) => void): () => void {
    this.listeners.add(listener);
    queueMicrotask(() => { const held = this.backlog; this.backlog = []; for (const msg of held) listener(msg); });
    return () => this.listeners.delete(listener);
  }
  onClose(listener: () => void): () => void {
    this.closes.add(listener);
    if (this.ended) queueMicrotask(listener);
    return () => this.closes.delete(listener);
  }
  close(): void {
    if (this.ended) return;
    this.ended = true;
    this.listeners.clear(); this.backlog = [];
    this.onViewClose();
  }
  deliver(msg: PortMessage): void {
    if (this.ended) return;
    queueMicrotask(() => {
      if (this.ended) return;
      if (this.listeners.size === 0) { if (this.backlog.length < 1_024) this.backlog.push(msg); else this.close(); return; }
      for (const receive of this.listeners) receive(msg);
    });
  }
  end(): void {
    if (this.ended) return;
    queueMicrotask(() => {
      if (this.ended) return;
      this.ended = true;
      for (const listener of this.closes) listener();
      this.listeners.clear();
    });
  }
}

class TerminalLink {
  private leaseGen: number | null = null;
  private nextInputSeq = 1;
  private readonly queue: Uint8Array[] = [];
  private queuedBytes = 0;
  private inFlight: { seq: number; payload: Uint8Array } | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private readonly lease: LeaseAsk<PortMessage>;
  private closed = false;
  readonly port: LocalPort;
  private readonly key: TerminalKey;
  private readonly viewId = uuidv7();
  private readonly conn: KspConnection;

  constructor(key: TerminalKey, conn: KspConnection) {
    this.key = key;
    this.conn = conn;
    this.port = new LocalPort((msg) => this.fromView(msg), () => this.close());
    this.lease = new LeaseAsk<PortMessage>({
      acquire: (takeover, granted, refused) =>
        void this.forward("lease.acquire", { ...this.key, view_id: this.viewId, takeover }, (body) => granted(body["lease_gen"] as number), refused),
      granted: (leaseGen) => { this.leaseGen = leaseGen; this.post({ kind: "lease", lease_gen: leaseGen }); this.pump(); },
      lost: (code, fence) => {
        this.dropInput();
        this.post(fence ?? (code === "E_LEASE_HELD" || code === "E_LEASE_FENCED" || code === "E_ACCESS_LEVEL"
          ? { kind: "lease_error", code } : { kind: "error", code, request: "lease.acquire" }));
      },
      settled: () => this.pump(),
    });
    void conn.closed.then(() => {
      if (this.closed) return;
      this.post({ kind: "closed", reason: conn.closeReason ?? "lost", input_dropped: this.inFlight !== null || this.queue.length > 0 });
      this.close();
    });
  }

  private post(msg: PortMessage): void { if (!this.closed) this.port.deliver(msg); }

  private fromView(msg: PortMessage): void {
    if (this.closed) return;
    switch (msg["kind"]) {
      case "attach":
        void this.forward("session.attach", { ...this.key, after_seq: msg["after_seq"] ?? null, view_id: this.viewId }, (body) => {
          this.post({ kind: "attached", mode: body["mode"], snapshot: body["snapshot"], first_seq: body["first_seq"], dims: body["dims"], state: body["state"] });
        });
        break;
      case "snapshot":
        void this.forward("terminal.snapshot", { ...this.key, max_bytes: msg["max_bytes"] }, (body) => this.post({ kind: "snapshot_meta", meta: body["snapshot"] }));
        break;
      case "lease":
        this.lease.ask(msg["takeover"] === true);
        break;
      case "release":
        // There is no lease.release (M4 section 6.4); dropping local input is
        // enough until the view closes, which ends the lease on the Mac.
        this.lease.stop();
        this.leaseGen = null;
        this.dropInput();
        break;
      case "input": {
        const bytes = msg["bytes"];
        if ((this.leaseGen === null && !this.lease.keeping) || !(bytes instanceof ArrayBuffer) || bytes.byteLength === 0) return;
        if (this.queuedBytes + bytes.byteLength > INPUT_QUEUE_BYTES) { this.post({ kind: "error", code: "E_INPUT_WINDOW", request: "terminal.input" }); return; }
        this.queuedBytes += bytes.byteLength;
        for (let offset = 0; offset < bytes.byteLength; offset += MAX_INPUT_PAYLOAD) {
          this.queue.push(new Uint8Array(bytes.slice(offset, Math.min(bytes.byteLength, offset + MAX_INPUT_PAYLOAD))));
        }
        this.pump();
        break;
      }
      case "ack":
        this.conn.event("terminal.ack", { ...this.key, view_id: this.viewId, through_seq: msg["through_seq"] });
        break;
      default:
        // "resize" is never forwarded: the phone does not reflow the Mac's terminal.
        break;
    }
  }

  private async forward(type: string, body: Record<string, unknown>, ok: (body: Record<string, unknown>) => void, refuse?: (code: string, details?: Record<string, unknown>) => void): Promise<void> {
    try {
      const response = await this.conn.request(type, body);
      if (this.closed) return;
      if (response.ok) ok(response.body);
      else if (refuse !== undefined) refuse(response.error.code, response.error.details as Record<string, unknown> | undefined);
      else this.post({ kind: "error", code: response.error.code, request: type });
    } catch {
      // The close path reports the loss.
    }
  }

  /** Input not sent yet. What is in flight still has its own answer to come. */
  private dropInput(): void {
    this.queue.length = 0;
    this.queuedBytes = this.inFlight?.payload.byteLength ?? 0;
  }

  private pump(): void {
    if (this.inFlight !== null || this.closed || this.leaseGen === null || this.lease.settling) return;
    const payload = this.queue.shift();
    if (payload === undefined) return;
    const seq = this.nextInputSeq++;
    this.inFlight = { seq, payload };
    this.conn.input(this.key, seq, this.leaseGen, payload);
  }

  onBinary(frame: LinkBinary): void {
    if (this.closed || frame.session_id !== this.key.session_id || frame.runtime_epoch !== this.key.runtime_epoch) return;
    if (frame.kind === "output") this.post({ kind: "output", seq: frame.position, bytes: frame.bytes });
    else this.post({ kind: "snapshot_chunk", index: frame.position, bytes: frame.bytes });
  }

  onEvent(type: string, body: Record<string, unknown>): void {
    if (this.closed || body["session_id"] !== this.key.session_id || body["runtime_epoch"] !== this.key.runtime_epoch) return;
    if (type === "terminal.input_ack") {
      const error = body["error"];
      const through = body["through_input_seq"] as number;
      if (error === undefined && this.inFlight !== null && through >= this.inFlight.seq) {
        this.queuedBytes -= this.inFlight.payload.byteLength;
        this.inFlight = null;
        this.pump();
      } else if (error === "E_INPUT_WINDOW" && this.inFlight !== null) {
        if (this.retry !== null) clearTimeout(this.retry);
        this.retry = setTimeout(() => {
          const flight = this.inFlight;
          if (flight !== null && this.leaseGen !== null && !this.closed) this.conn.input(this.key, flight.seq, this.leaseGen, flight.payload);
        }, WINDOW_RETRY_MS);
      } else if (typeof error === "string") {
        const refused = this.inFlight;
        this.inFlight = null;
        if (error === "E_LEASE_FENCED" && (this.leaseGen !== null || this.lease.keeping)) {
          // Another writer took the lease. This input was never forwarded, so it goes first once the lease is back.
          if (refused !== null) this.queue.unshift(refused.payload);
          this.leaseGen = null;
          this.lease.fenced({ kind: "input_ack", through_input_seq: through, error });
          return;
        }
        this.dropInput();
      }
      this.post({ kind: "input_ack", through_input_seq: through, ...(typeof error === "string" ? { error } : {}) });
    } else if (type === "terminal.resized") this.post({ kind: "resized", seq: body["seq"], cols: body["cols"], rows: body["rows"] });
    else if (type === "terminal.exit") this.post({ kind: "exit", seq: body["seq"], exit: body["exit"] });
    else if (type === "terminal.resync") this.post({ kind: "resync", ...body });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.retry !== null) clearTimeout(this.retry);
    this.lease.stop();
    this.queue.length = 0;
    this.inFlight = null;
    this.leaseGen = null;
    this.conn.close();
    this.port.end();
  }
}

export async function openTerminal(open: OpenConnection, key: TerminalKey): Promise<TerminalPort> {
  let link: TerminalLink | null = null;
  let opened;
  try {
    opened = await open("terminal", {
      onBinary: (frame) => link?.onBinary(frame),
      onEvent: (event) => link?.onEvent(event.type, event.body),
    });
  } catch (error) {
    const e = error as { code?: string; message?: string; retryable?: boolean };
    throw new BridgeError(e.code ?? "E_DISCONNECTED", e.message ?? "cannot open the terminal", e.retryable !== false);
  }
  link = new TerminalLink(key, opened.conn);
  return link.port;
}
