// The seam between the renderer's KSP logic and its transport (M13 section
// 9.3, client half). On Tauri, `OpenConnection` calls `ksp_open`: the Rust
// relay opens the socket and sends `hello` with the token, so the webview
// never sees it (relay rule 1), and frames cross a `tauri::ipc::Channel`. In
// Node tests it is a `KspClient` on a Unix socket plus a local `hello`.
// Either way the code above this seam is the same.
import type { KspEvent, KspResponse } from "@kairos/ksp/browser";

export type { KspEvent, KspResponse };

export type TerminalKey = { session_id: string; runtime_epoch: number };

/** A relayed binary frame, classified by the transport (M4 section 4.4). */
export type LinkBinary = {
  kind: "output" | "snapshot_chunk";
  session_id: string;
  runtime_epoch: number;
  /** `seq` for output, chunk index for snapshot_chunk. */
  position: number;
  bytes: ArrayBuffer;
};

/** The subset of `KspClient` the renderer uses, on any transport. */
export interface KspConnection {
  request(type: string, body: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<KspResponse>;
  /** A client event frame (`terminal.ack`). */
  event(type: string, body: Record<string, unknown>): void;
  /** A binary `input` frame (M4 section 4.3). */
  input(key: TerminalKey, inputSeq: number, leaseGen: number, payload: Uint8Array): void;
  close(): void;
  readonly closed: Promise<void>;
  /**
   * The relay's closed reason (`daemon_lost`, `limit`, `error`,
   * `buffer_full`; M13 section 9.3 rule 7), `closed` after a client close,
   * or undefined when the transport gave none.
   */
  readonly closeReason?: string | undefined;
}

export type LinkHandlers = {
  onEvent: (event: KspEvent) => void;
  onBinary?: (frame: LinkBinary) => void;
};

/**
 * Opens one authenticated KSP connection. `control` asks for `event.push`;
 * `terminal` asks for `terminal.stream`. Resolves with the `hello` response
 * body (no secret) or rejects with a `BridgeError` carrying the KSP code.
 */
export type OpenConnection = (kind: "control" | "terminal", handlers: LinkHandlers) => Promise<{ conn: KspConnection; hello: Record<string, unknown> }>;
