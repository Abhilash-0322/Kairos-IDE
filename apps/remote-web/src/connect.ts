// One authenticated KSP connection over the gateway (strategy 3 "Request
// path", 6.4). Each connection costs one fresh ticket: challenge, sign with
// the device key, ticket, then `wss://<host>/ksp` with the ticket in the
// subprotocol list and `hello` (role `remote`, token = ticket) as the first
// frame. A ticket is single use, so a reconnect always starts again at the
// challenge.
import { KspClientCore, PROTOCOL, type KspEvent, type KspResponse } from "@kairos/ksp/browser";
import { GatewayError, type GatewayClient } from "./gateway.js";
import { CLOSE_REVOKED, openSocket, parseCloseReason, WebSocketTransport, type SocketFactory } from "./ws-transport.js";

export type TerminalKey = { session_id: string; runtime_epoch: number };

/** A relayed binary frame (M4 section 4.4), as the desktop bridge's link.ts names it. */
export type LinkBinary = { kind: "output" | "snapshot_chunk"; session_id: string; runtime_epoch: number; position: number; bytes: ArrayBuffer };

export interface KspConnection {
  request(type: string, body: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<KspResponse>;
  event(type: string, body: Record<string, unknown>): void;
  input(key: TerminalKey, inputSeq: number, leaseGen: number, payload: Uint8Array): void;
  close(): void;
  readonly closed: Promise<void>;
  /** `ws:<close code>`; `ws:4401` is a revoked device. */
  readonly closeReason: string | undefined;
}

export type LinkHandlers = { onEvent: (event: KspEvent) => void; onBinary?: (frame: LinkBinary) => void };

export type ConnectionKind = "control" | "terminal";

export type OpenConnection = (kind: ConnectionKind, handlers: LinkHandlers) => Promise<{ conn: KspConnection; hello: Record<string, unknown> }>;

/** Why a connection attempt failed, in the terms the banner needs. */
export class ConnectError extends Error {
  readonly code: string;
  /** False only for a revoked or forgotten device: retrying cannot help. */
  readonly retryable: boolean;
  constructor(code: string, message: string, retryable: boolean) {
    super(message);
    this.code = code;
    this.retryable = retryable;
  }
}

export const CLIENT = { name: "kairos-remote-web", version: "0.0.0" } as const;
const CAPABILITY: Record<ConnectionKind, string> = { control: "event.push", terminal: "terminal.stream" };
/** BIN.output and BIN.snapshot_chunk (packages/ksp/src/pty/codec.ts); compared by value to keep this file free of the codec. */
const BIN_OUTPUT = 0x01;
const BIN_SNAPSHOT_CHUNK = 0x03;

export function isRevoked(error: unknown): boolean {
  return error instanceof ConnectError && error.code === "E_DEVICE_REVOKED";
}

/** `wss://host:port/ksp` from the page origin. */
export function socketUrl(origin: string): string {
  const url = new URL("/ksp", origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

export type DeviceCredentials = { device_id: string; privateKey: CryptoKey };

export function remoteOpener(options: {
  gateway: GatewayClient;
  device: () => Promise<DeviceCredentials | null>;
  socket: SocketFactory;
  timeoutMs?: number;
  /** hello's `client`; the native app names itself (KAI-094 lane D). */
  client?: { name: string; version: string };
}): OpenConnection {
  return async (kind, handlers) => {
    const device = await options.device();
    if (device === null) throw new ConnectError("E_NOT_PAIRED", "This device is not paired.", false);
    let ticket: string;
    try {
      ticket = await options.gateway.issueTicket(device.device_id, device.privateKey);
    } catch (error) {
      if (error instanceof GatewayError) {
        // 6.4: /api/ticket answers 401 E_DEVICE_REVOKED for a revoked device,
        // and a device the Mac no longer knows answers E_PAIRING_INVALID.
        const gone = error.code === "E_DEVICE_REVOKED" || (error.status === 401 && error.code === "E_PAIRING_INVALID");
        throw new ConnectError(gone ? "E_DEVICE_REVOKED" : error.code, error.message, !gone);
      }
      throw new ConnectError("E_UNREACHABLE", (error as Error).message, true);
    }
    let socket;
    try {
      socket = await openSocket(options.socket, socketUrl(options.gateway.origin), ticket, options.timeoutMs);
    } catch (error) {
      const code = (error as { closeCode?: number }).closeCode;
      if (code === CLOSE_REVOKED) throw new ConnectError("E_DEVICE_REVOKED", "This device's access was removed.", false);
      throw new ConnectError("E_UNREACHABLE", (error as Error).message, true);
    }
    const transport = new WebSocketTransport(socket);
    const client = new KspClientCore(transport, {
      timeoutMs: options.timeoutMs ?? 10_000,
      onEvent: handlers.onEvent,
      onBinary: (frame) => {
        const kindOf = frame.binType === BIN_OUTPUT ? "output" : frame.binType === BIN_SNAPSHOT_CHUNK ? "snapshot_chunk" : null;
        if (kindOf === null) return;
        const { payload } = frame;
        // A view owns its ArrayBuffer; copy out of the decoder's buffer.
        const bytes = payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength) as ArrayBuffer;
        handlers.onBinary?.({ kind: kindOf, session_id: frame.sessionId, runtime_epoch: frame.runtimeEpoch, position: frame.position, bytes });
      },
    });
    let hello: KspResponse;
    try {
      hello = await client.hello({ token: ticket, role: "remote", capabilities: [CAPABILITY[kind]], protocol: { major: PROTOCOL.major, minor: PROTOCOL.minor }, client: { ...(options.client ?? CLIENT) } });
    } catch (error) {
      client.close();
      await client.closed;
      if (parseCloseReason(client.closeReason) === CLOSE_REVOKED) throw new ConnectError("E_DEVICE_REVOKED", "This device's access was removed.", false);
      throw new ConnectError("E_UNREACHABLE", `hello: ${(error as Error).message}`, true);
    }
    if (!hello.ok) {
      client.close();
      const code = hello.error.code;
      throw new ConnectError(code, hello.error.message, code !== "E_DEVICE_REVOKED");
    }
    const conn: KspConnection = {
      request: (type, body, opts) => client.request(type, body, opts),
      event: (type, body) => client.event(type, body),
      input: (key, seq, leaseGen, payload) => client.input(key, seq, leaseGen, payload),
      close: () => client.close(),
      closed: client.closed,
      get closeReason() { return client.closeReason; },
    };
    return { conn, hello: hello.body };
  };
}
