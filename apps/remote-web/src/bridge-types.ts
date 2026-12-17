// The renderer's KairosBridge (apps/desktop/src/renderer/bridge.ts, M13
// section 9.3), restated here because apps/desktop has no package exports and
// the root typecheck runs before any build. desktop-fit.ts, compiled only by
// the root typecheck, fails if these types stop fitting the desktop's, so the
// two cannot drift silently.
import type { KspEvent } from "@kairos/ksp/browser";

export type LoadMessage =
  | { kind: "event"; load_id: string; event: KspEvent }
  | { kind: "reload_required"; load_id: string; reason: "connection_lost" | "daemon_epoch" | "cursor_expired" | "overrun" | "buffer_full" | "grant_changed" | "daemon_ready" };

export type DaemonStatus = {
  state: "absent" | "starting" | "recovering" | "ready" | "failed";
  remediation: string | null;
  hello?: Record<string, unknown> | null;
  startedBy?: "already-running" | "kairos-services" | "launchd" | null;
  elapsedMs?: number;
};

export type TerminalKey = { session_id: string; runtime_epoch: number };

export interface TerminalPort {
  post(msg: Record<string, unknown>): void;
  postTransfer(msg: Record<string, unknown>, transfer: ArrayBuffer[]): void;
  close(): void;
  onMessage(cb: (msg: Record<string, unknown>) => void): () => void;
  onClose(cb: () => void): () => void;
}

export interface KairosBridge {
  daemon: {
    status(): Promise<DaemonStatus>;
    ensureStarted(): Promise<DaemonStatus>;
  };
  ksp: {
    call(type: string, body: object): Promise<Record<string, unknown>>;
    beginLoad(): Promise<{ load_id: string; subscribed?: boolean }>;
    onEvent(listener: (msg: LoadMessage) => void): () => void;
    openTerminal(key: TerminalKey): Promise<TerminalPort>;
  };
  security: { report(): Promise<Record<string, unknown>> };
}

export class BridgeError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;
  constructor(code: string, message: string, retryable = false, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.retryable = retryable;
    if (details !== undefined) this.details = details;
  }
}
