/// <reference types="vite/client" />
// One terminal connection per open view (M13 section 9.3, 1.9a addition 3;
// M15 sections 3.1 and 3.2). openTerminal opens a new KSP connection of kind
// `terminal` (the relay sends hello with capability terminal.stream) and
// returns a TerminalPort bound to it. Closing the port closes the
// connection, which ends the view's writer lease and its stream (M4 section
// 6.4: closing the connection is the release). A webview reload or crash is
// handled by the Rust relay (relay rule 6).
//
// Moved from the pre-Tauri main process (KAI-073 inventory section 11.1):
// MessageChannelMain becomes an in-realm port object, Buffer becomes
// Uint8Array, and the port table is unchanged.
//
// Input is stop-and-wait per connection, as in the CLI (apps/cli/attach.ts):
// the next frame goes only after kairosd's terminal.input_ack for the
// previous one, so a frame refused with E_INPUT_WINDOW is resent with the
// same input_seq and never arrives out of order.
import { LeaseAsk } from "@kairos/ksp/browser";
import { BridgeError, type TerminalPort } from "../bridge.js";
import { uuidv7 } from "../uuid.js";
import type { KspConnection, KspEvent, LinkBinary, OpenConnection, TerminalKey } from "./link.js";

type PortMessage = Record<string, unknown>;

/** M4 section 4.3: one input payload is at most 65,536 B and is never split. */
const MAX_INPUT_PAYLOAD = 65_536;
const WINDOW_RETRY_MS = 100;
const INPUT_QUEUE_BYTES = 2_097_152; // Existing KSP client_window per view.
/** Messages held before the view registers a listener; over either bound the port closes. */
const BACKLOG_MESSAGES = 1_024;
const BACKLOG_BYTES = 4 * 1024 * 1024 + 2_097_152;
/** View messages held until the first attach is sent (relay rule 8). */
const BEFORE_ATTACH_MESSAGES = 64;

/**
 * The view's end of a terminal connection. Delivery is asynchronous, as a
 * MessagePort's is, so a view never re-enters itself from `post`.
 */
class LocalPort implements TerminalPort {
  private readonly listeners = new Set<(msg: PortMessage) => void>();
  private readonly closes = new Set<() => void>();
  private backlog: PortMessage[] = [];
  private backlogBytes = 0;
  private ended = false;
  private readonly toBridge: (msg: PortMessage) => void;
  private readonly onViewClose: () => void;

  constructor(toBridge: (msg: PortMessage) => void, onViewClose: () => void) {
    this.toBridge = toBridge;
    this.onViewClose = onViewClose;
  }

  post(msg: PortMessage): void {
    if (!this.ended) queueMicrotask(() => { if (!this.ended) this.toBridge(msg); });
  }
  postTransfer(msg: PortMessage): void { this.post(msg); }
  onMessage(listener: (msg: PortMessage) => void): () => void {
    this.listeners.add(listener);
    queueMicrotask(() => {
      const messages = this.backlog; this.backlog = []; this.backlogBytes = 0;
      for (const msg of messages) for (const receive of this.listeners) receive(msg);
    });
    return () => this.listeners.delete(listener);
  }
  onClose(listener: () => void): () => void {
    this.closes.add(listener);
    if (this.ended) queueMicrotask(listener);
    return () => this.closes.delete(listener);
  }
  /** The view closed its port: the bridge closes the connection. */
  close(): void {
    if (this.ended) return;
    this.ended = true;
    this.listeners.clear(); this.backlog = []; this.backlogBytes = 0;
    this.onViewClose();
  }

  /** Bridge side: deliver one message to the view. */
  deliver(msg: PortMessage): void {
    if (this.ended) return;
    queueMicrotask(() => {
      if (this.ended) return;
      if (this.listeners.size > 0) { for (const receive of this.listeners) receive(msg); return; }
      const bytes = msg["bytes"] instanceof ArrayBuffer ? msg["bytes"].byteLength : 0;
      if (this.backlog.length >= BACKLOG_MESSAGES || this.backlogBytes + bytes > BACKLOG_BYTES) this.close();
      else { this.backlog.push(msg); this.backlogBytes += bytes; }
    });
  }
  /** Bridge side: the connection ended. Queued messages still arrive first. */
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

/**
 * Probe builds only (VITE_KAIROS_PROBE, compiled out otherwise): fault
 * injection for M15-C4's reattach trials, and a tap of the view-facing port
 * messages so a driver can see attach modes, closes, and lease results.
 */
const PROBE = typeof import.meta.env === "object" && import.meta.env.VITE_KAIROS_PROBE === "1"; // false under Node tests
const probeViews = new Set<TerminalView>();
type PortTap = (message: PortMessage) => void;
if (PROBE) {
  (globalThis as { __kairosFaults?: unknown }).__kairosFaults = {
    /** As kairosd's terminal.resync: the view restarts stage 1 on the same connection. */
    resync: () => { for (const view of probeViews) view.probeInject({ kind: "resync" }); return probeViews.size; },
    /** Swallows the next output frame, so the view sees a seq gap. */
    gap: () => { for (const view of probeViews) view.probeDropNextOutput(); return probeViews.size; },
    /** Closes the KSP connection: kairosd sees the client go, and the view gets closed daemon_lost. */
    drop: () => { for (const view of probeViews) view.probeDrop(); return probeViews.size; },
  };
}

class TerminalView {
  private leaseGen: number | null = null;
  private nextInputSeq = 1;
  private readonly inputQueue: Uint8Array[] = [];
  private inputBytes = 0;
  private inputInFlight: { seq: number; payload: Uint8Array } | null = null;
  private inputRetry: ReturnType<typeof setTimeout> | null = null;
  private readonly lease: LeaseAsk<PortMessage>;
  private closed = false;
  private sawLimitError = false;
  /** Relay rule 8: session.attach is the first frame; other view messages wait until an attach succeeds. */
  private attachSent = false;
  private readonly beforeAttach: PortMessage[] = [];
  readonly port: LocalPort;
  private readonly key: TerminalKey;
  private readonly viewId: string;
  private readonly client: KspConnection;
  private readonly onClosed: () => void;
  private freshSnapshot: boolean;

  constructor(key: TerminalKey, viewId: string, client: KspConnection, onClosed: () => void, freshSnapshot: boolean) {
    this.key = key;
    this.viewId = viewId;
    this.client = client;
    this.onClosed = onClosed;
    this.freshSnapshot = freshSnapshot;
    this.port = new LocalPort((msg) => this.onPortMessage(msg), () => this.close());
    this.lease = new LeaseAsk<PortMessage>({
      acquire: (takeover, granted, refused) =>
        void this.forward("lease.acquire", { ...this.key, view_id: this.viewId, takeover }, (body) => granted(body["lease_gen"] as number), refused),
      granted: (leaseGen) => {
        this.leaseGen = leaseGen;
        this.post({ kind: "lease", lease_gen: leaseGen });
        this.pumpInput();
      },
      lost: (code, fence) => {
        this.dropInput();
        if (fence !== null) this.post(fence);
        else if (code === "E_LEASE_HELD" || code === "E_LEASE_FENCED") this.post({ kind: "lease_error", code });
        else this.post({ kind: "error", code, request: "lease.acquire" });
      },
      settled: () => this.pumpInput(),
    });
    void client.closed.then(() => this.onConnectionClosed());
    if (PROBE) probeViews.add(this);
  }

  private probeSkipOutput = false;
  probeInject(message: PortMessage): void { this.post(message); }
  probeDropNextOutput(): void { this.probeSkipOutput = true; }
  probeDrop(): void { this.client.close(); }

  private post(message: PortMessage): void {
    if (this.closed) return;
    if (PROBE && message["kind"] !== "output" && message["kind"] !== "snapshot_chunk") {
      (globalThis as { __kairosPortTap?: PortTap }).__kairosPortTap?.({ ...message, view_id: this.viewId });
    }
    this.port.deliver(message);
  }

  private onPortMessage(message: PortMessage): void {
    if (this.closed) return;
    const kind = message["kind"];
    // Relay rule 8, and M15 section 5.4: session.attach is the first frame, and
    // the view's other messages (its lease request above all) wait until an
    // attach has SUCCEEDED. A refused attach leaves the connection unattached;
    // a lease.acquire sent then fails, and nothing would ask again after the
    // retried attach succeeds (found live in M15-C6, 2026-11-24).
    if (kind !== "attach" && !this.attachSent) {
      if (this.beforeAttach.length < BEFORE_ATTACH_MESSAGES) this.beforeAttach.push(message);
      return;
    }
    if (kind === "attach") {
      const after = this.freshSnapshot ? null : message["after_seq"] ?? null;
      this.freshSnapshot = false;
      void this.forward("session.attach", { ...this.key, after_seq: after, view_id: this.viewId }, (body) => {
        this.post({ kind: "attached", mode: body["mode"], snapshot: body["snapshot"], first_seq: body["first_seq"], dims: body["dims"], state: body["state"] });
        if (!this.attachSent) {
          this.attachSent = true;
          for (const held of this.beforeAttach.splice(0)) this.onPortMessage(held);
        }
      });
    } else if (kind === "snapshot") {
      // The port table carries snapshot frames but not the terminal.snapshot
      // response; the meta goes as snapshot_meta so the view can verify the
      // hash (M3 section 9 stage 4).
      void this.forward("terminal.snapshot", { ...this.key, max_bytes: message["max_bytes"] }, (body) => {
        this.post({ kind: "snapshot_meta", meta: body["snapshot"] });
      });
    } else if (kind === "lease") {
      this.lease.ask(message["takeover"] === true);
    } else if (kind === "release") {
      // The person gave control back. v1 has no lease.release: closing the connection is the release (M4
      // section 6.4 rule 6), also for a grant still under way. The view reattaches and does not ask again.
      if (this.leaseGen === null && !this.lease.asking) return;
      this.dropInput();
      this.post({ kind: "closed", reason: "released", input_dropped: false });
      this.close();
    } else if (kind === "input") {
      const bytes = message["bytes"];
      if (this.leaseGen === null && !this.lease.keeping) return;
      if (bytes instanceof ArrayBuffer && bytes.byteLength > 0) {
        if (this.inputBytes + bytes.byteLength > INPUT_QUEUE_BYTES || this.inputQueue.length >= INPUT_QUEUE_BYTES / 64) {
          this.post({ kind: "error", code: "E_INPUT_WINDOW", request: "terminal.input" });
          return;
        }
        this.inputBytes += bytes.byteLength;
        for (let offset = 0; offset < bytes.byteLength; offset += MAX_INPUT_PAYLOAD) {
          this.inputQueue.push(new Uint8Array(bytes.slice(offset, Math.min(bytes.byteLength, offset + MAX_INPUT_PAYLOAD))));
        }
        this.pumpInput();
      }
    } else if (kind === "resize") {
      if (this.leaseGen === null) return; // No lease: never send a resize (M15 section 5.3).
      void this.forward("terminal.resize", { ...this.key, cols: message["cols"], rows: message["rows"], lease_gen: this.leaseGen }, () => {}, (code) => {
        const refusal = { kind: "error", code, request: "terminal.resize" };
        if (code === "E_LEASE_FENCED") this.fenced(refusal);
        else this.post(refusal);
      });
    } else if (kind === "ack") {
      this.client.event("terminal.ack", { ...this.key, view_id: this.viewId, through_seq: message["through_seq"] });
    }
  }

  private async forward(type: string, body: Record<string, unknown>, ok: (body: Record<string, unknown>) => void, refuse?: (code: string, details?: Record<string, unknown>) => void): Promise<void> {
    try {
      const response = await this.client.request(type, body);
      if (this.closed) return;
      if (response.ok) ok(response.body);
      else if (refuse !== undefined) refuse(response.error.code, response.error.details as Record<string, unknown> | undefined);
      else this.post({ kind: "error", code: response.error.code, request: type, retryable: response.error.retryable === true, ...(response.error.details === undefined ? {} : { details: response.error.details }) });
    } catch (error) {
      // The connection-close path reports the loss; log for diagnostics.
      console.error(`kairos: terminal ${type} failed:`, (error as Error).message);
    }
  }

  /** kairosd refused input or a resize: another writer took the lease. The view hears of it only if it stays lost. */
  private fenced(refusal: PortMessage): void {
    if (this.leaseGen === null && !this.lease.keeping) { this.dropInput(); this.post(refusal); return; }
    this.leaseGen = null;
    this.lease.fenced(refusal);
  }

  /** Input not sent yet. What is in flight still has its own answer to come. */
  private dropInput(): void {
    this.inputQueue.length = 0;
    this.inputBytes = this.inputInFlight?.payload.byteLength ?? 0;
  }

  private pumpInput(): void {
    if (this.inputInFlight !== null || this.closed || this.lease.settling) return;
    if (this.leaseGen === null) {
      // No lease: drop, never queue (M15 section 5.3). The view already
      // showed its notice.
      if (!this.lease.keeping) this.dropInput();
      return;
    }
    const payload = this.inputQueue.shift();
    if (payload === undefined) return;
    const seq = this.nextInputSeq++;
    this.inputInFlight = { seq, payload };
    this.client.input(this.key, seq, this.leaseGen, payload);
  }

  onBinary(frame: LinkBinary): void {
    if (this.closed) return;
    if (frame.session_id !== this.key.session_id || frame.runtime_epoch !== this.key.runtime_epoch) return;
    if (PROBE && this.probeSkipOutput && frame.kind === "output") { this.probeSkipOutput = false; return; }
    // KAI-062: every output seq a view is handed, so the UI-kill run can count skipped and doubled seqs.
    if (PROBE && frame.kind === "output") (globalThis as { __kairosOutputTap?: (viewId: string, session: string, seq: number, bytes: number) => void }).__kairosOutputTap?.(this.viewId, frame.session_id, frame.position, frame.bytes.byteLength);
    if (frame.kind === "output") this.post({ kind: "output", seq: frame.position, bytes: frame.bytes });
    else this.post({ kind: "snapshot_chunk", index: frame.position, bytes: frame.bytes });
  }

  onEvent(event: KspEvent): void {
    if (this.closed) return;
    const body = event.body;
    if (event.type === "connection.error") {
      if (body["code"] === "E_LIMIT_CONNECTIONS") this.sawLimitError = true;
      return;
    }
    if (body["session_id"] !== this.key.session_id || body["runtime_epoch"] !== this.key.runtime_epoch) return;
    if (event.type === "terminal.input_ack") {
      const error = body["error"];
      const through = body["through_input_seq"] as number;
      if (error === undefined && this.inputInFlight !== null && through >= this.inputInFlight.seq) {
        this.inputBytes -= this.inputInFlight.payload.byteLength;
        this.inputInFlight = null;
        this.pumpInput();
      } else if (error === "E_INPUT_WINDOW" && this.inputInFlight !== null) {
        // Retryable flow control: resend with the same input_seq after a pause.
        if (this.inputRetry !== null) clearTimeout(this.inputRetry);
        this.inputRetry = setTimeout(() => {
          const flight = this.inputInFlight;
          if (flight !== null && this.leaseGen !== null && !this.closed) this.client.input(this.key, flight.seq, this.leaseGen, flight.payload);
        }, WINDOW_RETRY_MS);
      } else if (typeof error === "string") {
        const refused = this.inputInFlight;
        this.inputInFlight = null;
        if (error === "E_LEASE_FENCED") {
          // Never forwarded (M4 section 6.4), so it goes first once the lease is back.
          if (refused !== null) this.inputQueue.unshift(refused.payload);
          this.fenced({ kind: "input_ack", through_input_seq: through, error });
          return;
        }
        this.dropInput(); // A hard refusal: the view decides.
      }
      this.post({ kind: "input_ack", through_input_seq: through, ...(typeof error === "string" ? { error } : {}) });
      return;
    }
    if (event.type === "terminal.resized") this.post({ kind: "resized", seq: body["seq"], cols: body["cols"], rows: body["rows"] });
    else if (event.type === "terminal.exit") this.post({ kind: "exit", seq: body["seq"], exit: body["exit"] });
    else if (event.type === "terminal.resync") this.post({ kind: "resync", ...body });
  }

  private onConnectionClosed(): void {
    if (this.closed) return;
    // Deliver the reconnect notice before the port ends.
    // The relay names limit and error closes (rule 7); anything else is a lost daemon.
    const relayReason = this.client.closeReason;
    this.post({
      kind: "closed",
      reason: this.sawLimitError || relayReason === "limit" ? "limit" : relayReason === "error" ? "error" : "daemon_lost",
      input_dropped: this.inputInFlight !== null || this.inputQueue.length > 0,
    });
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (PROBE) probeViews.delete(this);
    if (this.inputRetry !== null) clearTimeout(this.inputRetry);
    this.lease.stop();
    this.inputQueue.length = 0;
    this.inputBytes = 0;
    this.inputInFlight = null;
    this.leaseGen = null;
    this.client.close();
    this.port.end();
    this.onClosed();
  }
}

export class TerminalViews {
  private stopped = false;
  private generation = 0;
  private lastEpoch: number | null = null;
  private readonly views = new Map<string, TerminalView>();
  private readonly open: OpenConnection;

  constructor(open: OpenConnection) {
    this.open = open;
  }

  /** Opens a view's terminal connection and resolves with its port. */
  async openTerminal(key: TerminalKey): Promise<TerminalPort> {
    if (this.stopped) throw new BridgeError("E_DAEMON_UNAVAILABLE", "desktop terminal connections are closed");
    const generation = this.generation;
    const viewId = uuidv7();
    // The view binds only after hello; until then output is dropped.
    let view: TerminalView | null = null;
    let opened: Awaited<ReturnType<OpenConnection>>;
    try {
      opened = await this.open("terminal", {
        onBinary: (frame) => view?.onBinary(frame),
        onEvent: (event) => view?.onEvent(event),
      });
    } catch (error) {
      if (error instanceof BridgeError) throw error;
      throw new BridgeError("E_DAEMON_UNAVAILABLE", `cannot connect to kairosd: ${(error as Error).message}`);
    }
    if (this.stopped || generation !== this.generation) {
      opened.conn.close();
      throw new BridgeError("E_DAEMON_UNAVAILABLE", "terminal view closed while connecting");
    }
    const epoch = opened.hello["daemon_epoch"] as number;
    const freshSnapshot = this.lastEpoch !== epoch;
    this.lastEpoch = epoch;
    view = new TerminalView(key, viewId, opened.conn, () => this.views.delete(viewId), freshSnapshot);
    this.views.set(viewId, view);
    return view.port;
  }

  get openCount(): number { return this.views.size; }

  /** Ends every view, for example on page unload. */
  closeAll(): void {
    this.generation += 1;
    for (const view of [...this.views.values()]) view.close();
  }

  stop(): void { this.stopped = true; this.closeAll(); }
}
