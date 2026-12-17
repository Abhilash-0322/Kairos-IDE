// A KSP byte pipe over the gateway's WebSocket (strategy 6.4 "WebSocket
// framing"). Each binary message holds one or more whole KSP frames, the same
// bytes the Unix socket carries, so the shared KspClientCore and its frame
// decoder run unchanged on top. The gateway never sends text; a text message
// here is a protocol fault and ends the connection.
import type { KspTransport, TransportSink } from "@kairos/ksp/browser";

/** The subset of the DOM WebSocket this file uses, so Node tests can pass Node's own. */
export interface SocketLike {
  binaryType: string;
  readonly readyState: number;
  readonly protocol: string;
  send(data: Uint8Array<ArrayBuffer>): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: { data?: unknown; code?: number; reason?: string }) => void): void;
}

export type SocketFactory = (url: string, protocols: string[]) => SocketLike;

export const KSP_SUBPROTOCOL = "kairos.ksp.v1";
export const TICKET_PREFIX = "kairos.ticket.";
/** Gateway close codes that end retrying (6.3: a revoked device closes with 4401). */
export const CLOSE_REVOKED = 4401;
/** The device's access or project scope changed on the Mac: reconnect at once and reload (KAI-094 lane D round 3). */
export const CLOSE_GRANT_CHANGED = 4409;

const OPEN = 1;

/** The close the transport saw, in the KspClientCore reason string: `ws:<code>`. */
export function closeReasonOf(code: number | undefined): string {
  return `ws:${code ?? 1006}`;
}

export function parseCloseReason(reason: string | undefined): number | null {
  const match = /^ws:(\d+)$/.exec(reason ?? "");
  return match === null ? null : Number(match[1]);
}

/**
 * Opens the socket and resolves once it is open with the KSP subprotocol
 * selected. The ticket rides in Sec-WebSocket-Protocol because a browser
 * WebSocket cannot set headers, and it never appears in the URL.
 */
export function openSocket(factory: SocketFactory, url: string, ticket: string, timeoutMs = 10_000): Promise<SocketLike> {
  return new Promise((resolve, reject) => {
    const socket = factory(url, [KSP_SUBPROTOCOL, `${TICKET_PREFIX}${ticket}`]);
    socket.binaryType = "arraybuffer";
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; socket.close(); reject(Object.assign(new Error("WebSocket open timed out"), { closeCode: 1006 })); } }, timeoutMs);
    socket.addEventListener("open", () => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (socket.protocol !== KSP_SUBPROTOCOL) {
        socket.close(1002, "subprotocol");
        reject(Object.assign(new Error(`gateway selected subprotocol "${socket.protocol}"`), { closeCode: 1002 }));
        return;
      }
      resolve(socket);
    });
    socket.addEventListener("close", (event) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      reject(Object.assign(new Error(`WebSocket closed before open (${event.code ?? 1006})`), { closeCode: event.code ?? 1006 }));
    });
    socket.addEventListener("error", () => { /* A close event always follows; it carries the code. */ });
  });
}

export class WebSocketTransport implements KspTransport {
  private sink: TransportSink | undefined;
  private readonly early: (Uint8Array | { closed: string })[] = [];
  private ended = false;
  private readonly socket: SocketLike;

  constructor(socket: SocketLike) {
    this.socket = socket;
    socket.addEventListener("message", (event) => {
      if (this.ended) return;
      const data = event.data;
      if (!(data instanceof ArrayBuffer)) {
        // 6.4: text messages are not KSP. 1003 is "unsupported data".
        this.socket.close(1003, "binary only");
        this.finish(closeReasonOf(1003));
        return;
      }
      this.deliver(new Uint8Array(data));
    });
    socket.addEventListener("close", (event) => this.finish(closeReasonOf(event.code)));
  }

  private deliver(bytes: Uint8Array): void {
    if (this.sink === undefined) this.early.push(bytes);
    else this.sink.data(bytes);
  }

  private finish(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    if (this.sink !== undefined) this.sink.close(reason);
    else this.early.push({ closed: reason });
  }

  start(sink: TransportSink): void {
    if (this.sink !== undefined) throw new Error("transport already started");
    this.sink = sink;
    for (const item of this.early.splice(0)) {
      if (item instanceof Uint8Array) sink.data(item);
      else { sink.close(item.closed); return; }
    }
  }

  write(bytes: Uint8Array): void {
    if (this.ended || this.socket.readyState !== OPEN) throw Object.assign(new Error("connection closed"), { code: "ECLOSED" });
    // KSP frames are freshly encoded, never views of a SharedArrayBuffer.
    this.socket.send(bytes as Uint8Array<ArrayBuffer>);
  }

  close(): void {
    if (this.ended) return;
    try { this.socket.close(1000, "client close"); } catch { /* Already closing. */ }
    this.finish(closeReasonOf(1000));
  }

  get closed(): boolean { return this.ended; }
}
