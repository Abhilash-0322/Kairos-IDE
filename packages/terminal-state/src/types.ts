// Public contract of M3 (docs/modules/m3-terminal-state.md sections 3, 6, 7, 8).
// No type here names an @xterm/* type, so a second implementation can satisfy
// the same contract tests (KAI-007 R1, M3-C22).

export type Palette = {
  fg: string;
  bg: string;
  cursor: string;
  /** Exactly 16 entries, "#rrggbb". */
  ansi: string[];
};

export type SessionKey = { session_id: string; runtime_epoch: number };

export type ModelSpec = {
  /** Dimensions in force at firstSeq. */
  cols: number;
  rows: number;
  /** Seq of the first event the model will see. */
  firstSeq: number;
  /** Set by the host; "gap" after a partial rebuild. */
  fidelity: "declared" | "gap";
  /** M3 section 10: 2,000 default and maximum in v1. */
  scrollbackLines: number;
  palette: Palette;
  /**
   * Stamped into SnapshotMeta. M3 section 6 requires session_id and
   * runtime_epoch in the meta, which `model.open` carries as Key (M2 section 9).
   */
  key?: SessionKey;
};

export type StreamEvent =
  | { kind: "output"; seq: number; bytes: Uint8Array; replay: boolean }
  | { kind: "resize"; seq: number; cols: number; rows: number };

export type SnapshotOptions = { maxBytes: number; waitMs: number };
export type SelfTestResult = { ok: boolean; failed: string[] };
export type Disposable = { dispose(): void };
export type Dims = { cols: number; rows: number };

export type UnfaithfulReason = "parser_carry_over_cap" | "over_cap" | "probe_failed" | "engine_error" | "tail_expired";

export type SnapshotMeta = {
  session_id: string;
  runtime_epoch: number;
  snapshot_id: string;
  format: 1;
  /** N: every event through N is included. */
  seq: number;
  /** Dimensions at N. */
  cols: number;
  rows: number;
  bytes: number;
  chunks: number;
  sha256: string;
  fidelity: "declared" | "gap";
  /** Section 4 names active in this snapshot. */
  approximations: string[];
  scrollback_rows: number;
  scrollback_dropped_rows: number;
  active_buffer: "normal" | "alternate";
  sync_active: boolean;
  carry_bytes: number;
  engine: { name: string; version: string; adapter_version: string };
  captured_at: string;
};

export type SnapshotResult =
  | { ok: true; meta: SnapshotMeta; payload: Uint8Array }
  | { ok: false; status: "unfaithful"; reason: UnfaithfulReason; retryable: boolean };

export type ModelStatus = {
  appliedSeq: number;
  cols: number;
  rows: number;
  fidelity: "declared" | "gap";
  activeBuffer: "normal" | "alternate";
};

export interface TerminalModel {
  /** Resolves when parsed. Events must arrive strictly in seq order. */
  apply(event: StreamEvent): Promise<void>;
  snapshot(opts: SnapshotOptions): Promise<SnapshotResult>;
  status(): ModelStatus;
  /** Fires once per live query reply. Replay-flagged events never reply. */
  onReply(listener: (bytes: Uint8Array, afterSeq: number) => void): Disposable;
  close(): void;
}

export interface TerminalStateAdapter {
  readonly engine: { name: string; version: string; adapterVersion: string };
  /** Run once per process; a failure makes every snapshot `probe_failed`. */
  selfTest(): SelfTestResult;
  open(spec: ModelSpec): TerminalModel;
}

/** Snapshot payload plus its meta, as a client receives it. */
export type Snapshot = { meta: SnapshotMeta; payload: Uint8Array };

export type ApplyOutcome = "applied" | "duplicate" | "gap";

export interface ClientBinding {
  /** Rejects with E_DIM_MISMATCH, E_HASH_MISMATCH, or E_FORMAT. */
  install(snapshot: Snapshot, view: Dims): Promise<void>;
  apply(event: StreamEvent): ApplyOutcome;
  readonly appliedSeq: number;
  /** Fires from the terminal's write callback; drives `terminal.ack`. */
  onParsed(listener: (seq: number) => void): Disposable;
  /** Resolves once every accepted event has been parsed. */
  drain(): Promise<void>;
  dispose(): void;
}

export class TerminalStateError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
    this.name = "TerminalStateError";
  }
}

/**
 * Structural view of a visible terminal that ClientBinding drives. It mirrors
 * the subset of `@xterm/xterm`'s Terminal the binding needs, without importing it.
 */
export interface ClientTerminal {
  readonly cols: number;
  readonly rows: number;
  write(data: Uint8Array | string, callback?: () => void): void;
  resize(cols: number, rows: number): void;
  reset(): void;
  readonly parser: {
    registerCsiHandler(id: { prefix?: string; intermediates?: string; final: string }, callback: (params: (number | number[])[]) => boolean): Disposable;
    registerDcsHandler(id: { prefix?: string; intermediates?: string; final: string }, callback: (data: string, params: (number | number[])[]) => boolean): Disposable;
    registerOscHandler(ident: number, callback: (data: string) => boolean): Disposable;
  };
}
