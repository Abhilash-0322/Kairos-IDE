// A KSP transport over the Rust relay (M13 section 9.3): inbound frames arrive
// on one `tauri::ipc::Channel` per connection, and outbound frames go out
// through commands. This file names no Tauri API; the caller passes the channel
// and the command calls, so tests run it on a fake channel and the package
// takes no Tauri dependency. No Node built-ins.
import type { KspTransport, TransportSink } from "./transport.js";

/** The relay's last message on a channel before it drops it (M13 section 9.3 rule 7). */
export type ChannelClosed = { kind: "closed"; reason: string };

/**
 * One message the relay sends on a connection's channel: relayed bytes
 * (an `ArrayBuffer` on Tauri, rule 4) or the closed message.
 */
export type ChannelMessage = ArrayBuffer | ArrayBufferView | number[] | ChannelClosed;

/** The part of Tauri's `Channel` this transport uses: a settable `onmessage`. */
export type ChannelLike = { onmessage: (message: ChannelMessage) => void };

export type ChannelTransportOptions = {
  /** The channel passed to `ksp_open`. The transport takes over its `onmessage`. */
  channel: ChannelLike;
  /** Sends one or more whole frames (`ksp_send`). A rejection is the relay's refusal. */
  send(bytes: Uint8Array): Promise<void>;
  /** Returns relay credit for bytes the client handled (`ksp_credit`, rule 5). */
  credit?(bytes: number): Promise<void> | void;
  /** Closes the connection on the relay (`ksp_close`). */
  close(): Promise<void> | void;
  /** Called when `credit` or `close` rejects; such a failure has no request to fail. */
  onError?(error: unknown): void;
};

function isClosed(message: ChannelMessage): message is ChannelClosed {
  return typeof message === "object" && message !== null && !Array.isArray(message) && (message as { kind?: unknown }).kind === "closed";
}

/** The relayed bytes of one channel message, or undefined when it is not bytes. */
export function channelBytes(message: ChannelMessage): Uint8Array | undefined {
  if (message instanceof Uint8Array) return message;
  if (message instanceof ArrayBuffer) return new Uint8Array(message);
  if (ArrayBuffer.isView(message)) return new Uint8Array(message.buffer, message.byteOffset, message.byteLength);
  if (Array.isArray(message)) return Uint8Array.from(message);
  return undefined;
}

export class ChannelTransport implements KspTransport {
  private readonly options: ChannelTransportOptions;
  private sink: TransportSink | undefined;
  private readonly early: (Uint8Array | ChannelClosed)[] = [];
  private ended = false;
  private closing = false;
  private owed = 0;

  constructor(options: ChannelTransportOptions) {
    this.options = options;
    options.channel.onmessage = (message) => this.receive(message);
  }

  private receive(message: ChannelMessage): void {
    if (this.ended) return;
    const item = isClosed(message) ? message : channelBytes(message);
    if (item === undefined) {
      this.finish("error");
      return;
    }
    if (this.sink === undefined) {
      this.early.push(item);
      return;
    }
    this.deliver(this.sink, item);
  }

  private deliver(sink: TransportSink, item: Uint8Array | ChannelClosed): void {
    if (item instanceof Uint8Array) {
      try {
        sink.data(item);
      } finally {
        this.repay(item.length);
      }
    } else {
      this.finish(item.reason);
    }
  }

  /** Coalesces credit for every chunk handled in one task into one `ksp_credit` call. */
  private repay(bytes: number): void {
    if (this.options.credit === undefined || bytes === 0) return;
    const first = this.owed === 0;
    this.owed += bytes;
    if (!first) return;
    queueMicrotask(() => {
      const owed = this.owed;
      this.owed = 0;
      if (this.ended || owed === 0) return;
      this.settle(() => this.options.credit!(owed));
    });
  }

  private settle(call: () => Promise<void> | void): void {
    try {
      const result = call();
      if (result !== undefined) result.catch((error: unknown) => this.options.onError?.(error));
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  private finish(reason: string | undefined): void {
    if (this.ended) return;
    this.ended = true;
    this.options.channel.onmessage = () => {};
    if (this.sink !== undefined) this.sink.close(reason);
    else this.early.push({ kind: "closed", reason: reason ?? "closed" });
  }

  start(sink: TransportSink): void {
    if (this.sink !== undefined) throw new Error("transport already started");
    this.sink = sink;
    for (const item of this.early.splice(0)) {
      if (item instanceof Uint8Array) {
        this.deliver(sink, item);
      } else {
        sink.close(item.reason);
        return;
      }
    }
  }

  write(bytes: Uint8Array): Promise<void> {
    if (this.ended || this.closing) return Promise.reject(Object.assign(new Error("connection closed"), { code: "ECLOSED" }));
    return this.options.send(bytes);
  }

  close(): void {
    if (this.ended || this.closing) return;
    this.closing = true;
    this.settle(() => this.options.close());
    this.finish("closed");
  }

  get closed(): boolean {
    return this.ended;
  }
}
