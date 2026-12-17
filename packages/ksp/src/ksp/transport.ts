// The byte pipe a KSP client runs over. The codec and client see only this
// interface, so the same client runs on a Node socket (CLI, kairosd tests) and
// on the Rust relay's channel in the webview (M13 section 9.3). No Node built-ins.

/** What a transport delivers to its one consumer. */
export type TransportSink = {
  /** Received bytes, in order. Chunks need not align with frames. */
  data(bytes: Uint8Array): void;
  /** The connection ended. Called once; `reason` is the relay's closed reason when it gave one. */
  close(reason?: string): void;
};

export interface KspTransport {
  /** Attaches the consumer. Called once; bytes that arrived before it are delivered first. */
  start(sink: TransportSink): void;
  /**
   * Sends bytes, one or more whole frames. A rejected promise means the
   * transport refused them, as the relay does with E_IPC_DENIED; the bytes
   * never reached the daemon.
   */
  write(bytes: Uint8Array): void | Promise<void>;
  /** Ends the connection. The sink's `close` follows. */
  close(): void;
  readonly closed: boolean;
}
