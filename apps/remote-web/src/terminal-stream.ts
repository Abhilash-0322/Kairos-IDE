// Copied from apps/desktop/src/renderer/terminal-stream.ts (KAI-094 lane C):
// apps/desktop has no package exports, so the PWA cannot import it. Keep the
// two in step; moving this class into @kairos/terminal-state is the follow-up.
import type { ClientBinding, ClientTerminal, Disposable, SnapshotMeta, StreamEvent } from "@kairos/terminal-state/types";
import type { TerminalKey } from "./bridge-types.js";

// Existing protocol bounds, kept local to avoid importing the Node KSP client
// into the sandbox. packages/ksp/src/ksp/version.ts defines the wire limits.
export const TERMINAL_WINDOW_BYTES = 2_097_152;
export const SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;
const MAX_CHUNK_BYTES = 262_144;
const MAX_OUTPUT_BYTES = 65_536;
const MAX_PENDING_ITEMS = TERMINAL_WINDOW_BYTES / 64;
/** SHA-256 of zero bytes, for the empty install of a session without history. */
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

type Options = {
  key: TerminalKey;
  terminal: ClientTerminal;
  binding: ClientBinding;
  acknowledge(seq: number): void;
  snapshot(): void;
  reattach(): void;
  ready(faithful?: boolean): void;
  gap(reason: string): void;
};

/** The component's actual ordered stream. Bytes never enter React state. */
export class TerminalStream {
  private generation = 0;
  private phase: "waiting" | "snapshot" | "installing" | "live" | "closed" = "waiting";
  private meta: SnapshotMeta | null = null;
  private readonly chunks = new Map<number, Uint8Array>();
  private readonly tail = new Map<number, StreamEvent>();
  private chunkBytes = 0;
  private tailBytes = 0;
  private parsed = -1;
  private installing = false;
  private faithfulSnapshot = false;
  private working = false;
  private work: Promise<void> = Promise.resolve();
  private exit: { seq: number; finish: () => void } | null = null;
  /** The first_seq of the latest tail attach, for a session that has no snapshot model. */
  private tailStart: number | null = null;
  private readonly options: Options;
  private activeParse: { generation: number; seq: number } | null = null;
  private readonly parsedListener: Disposable;

  constructor(options: Options) {
    this.options = options;
    this.parsedListener = options.binding.onParsed((seq) => {
      if (this.activeParse?.seq === seq && this.current(this.activeParse.generation)) {
        this.parsed = seq;
        this.options.acknowledge(seq);
      }
    });
  }

  get appliedSeq(): number { return this.parsed; }
  get ready(): boolean { return this.phase === "live"; }
  get faithful(): boolean { return this.ready && this.faithfulSnapshot; }
  get bufferedBytes(): number { return this.chunkBytes + this.tailBytes; }
  get resumeSeq(): number | null { return this.installing || this.parsed < 0 ? null : this.parsed; }

  begin(): void {
    if (this.phase === "closed") return;
    this.generation += 1;
    this.phase = "waiting";
    this.meta = null;
    this.chunks.clear();
    this.tail.clear();
    this.chunkBytes = 0;
    this.tailBytes = 0;
    this.exit = null;
    this.tailStart = null;
  }

  attached(mode: unknown, meta: unknown, firstSeq: unknown, dims: unknown): void {
    if (this.phase !== "waiting") return this.fail("Duplicate attach response");
    if (mode === "snapshot") {
      const size = dims as { cols?: number; rows?: number } | null;
      const snapshot = meta as SnapshotMeta | null;
      if (snapshot == null || typeof snapshot !== "object" || size?.cols !== snapshot.cols || size?.rows !== snapshot.rows || firstSeq !== snapshot.seq + 1) {
        return this.fail("Snapshot dimensions or sequence cut differ from attach");
      }
      this.snapshotMeta(snapshot);
    } else if (mode === "tail") {
      if (this.chunks.size || meta != null) return this.fail("Tail response contains snapshot bytes");
      this.tailStart = Number.isSafeInteger(firstSeq) && (firstSeq as number) >= 0 ? firstSeq as number : null;
      if (this.parsed < 0 || this.installing) {
        this.options.snapshot();
      } else if (!Number.isSafeInteger(firstSeq) || (firstSeq as number) < 0 || (firstSeq as number) > this.parsed + 1) {
        this.restart("Terminal sequence gap");
      } else {
        this.phase = "live";
        this.options.ready();
        this.pump();
      }
    } else this.fail("Unknown attach mode");
  }

  /**
   * A live session whose host keeps no terminal model refused the snapshot
   * (E_MODEL_UNAVAILABLE): render from the tail attach's first_seq, never
   * faithful, and leave the history-unavailable banner up (M15 section 5.5).
   * An empty, hash-verified install arms the binding at first_seq - 1, so
   * ClientBinding's own sequence check still guards every later event.
   */
  withoutHistory(): void {
    if (this.phase !== "waiting" || this.tailStart === null || this.installing) return;
    const start = this.tailStart;
    const generation = this.generation;
    const { cols, rows } = this.options.terminal;
    const meta: SnapshotMeta = {
      session_id: this.options.key.session_id, runtime_epoch: this.options.key.runtime_epoch, snapshot_id: "none", format: 1,
      seq: start - 1, cols, rows, bytes: 0, chunks: 0, sha256: EMPTY_SHA256, fidelity: "gap", approximations: ["history_unavailable"],
      scrollback_rows: 0, scrollback_dropped_rows: 0, active_buffer: "normal", sync_active: false, carry_bytes: 0,
      engine: { name: "none", version: "0", adapter_version: "0" }, captured_at: new Date(0).toISOString(),
    };
    this.phase = "installing";
    this.installing = true;
    this.work = this.work.then(async () => {
      if (!this.current(generation)) return;
      await this.options.binding.install({ meta, payload: new Uint8Array(0) }, { cols, rows });
      if (!this.current(generation)) return;
      this.parsed = start - 1;
      this.phase = "live";
      this.faithfulSnapshot = false;
      this.options.ready(false);
    }).catch(() => {
      if (this.current(generation)) this.options.gap("Terminal could not start without history");
    }).finally(() => {
      this.installing = false;
      this.pump();
    });
  }

  snapshotMeta(value: unknown): void {
    if (this.phase === "closed") return;
    if (this.phase !== "waiting" && this.phase !== "snapshot") return this.fail("Snapshot metadata outside a transfer");
    const meta = value as SnapshotMeta | null;
    if (meta == null || typeof meta !== "object" || meta.session_id !== this.options.key.session_id || meta.runtime_epoch !== this.options.key.runtime_epoch ||
        meta.format !== 1 || !Number.isSafeInteger(meta.seq) || meta.seq < this.parsed ||
        !Number.isSafeInteger(meta.bytes) || meta.bytes < 1 || meta.bytes > SNAPSHOT_MAX_BYTES ||
        !Number.isSafeInteger(meta.chunks) || meta.chunks < 1 || meta.chunks > meta.bytes || meta.chunks > MAX_PENDING_ITEMS ||
        !Number.isSafeInteger(meta.cols) || meta.cols < 2 || !Number.isSafeInteger(meta.rows) || meta.rows < 1 ||
        typeof meta.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(meta.sha256) || !Array.isArray(meta.approximations) ||
        (meta.fidelity !== "declared" && meta.fidelity !== "gap") || !Number.isSafeInteger(meta.scrollback_dropped_rows) || meta.scrollback_dropped_rows < 0) {
      return this.fail("Invalid snapshot metadata");
    }
    if (this.meta !== null) return this.fail("Duplicate snapshot metadata");
    this.meta = meta;
    this.phase = "snapshot";
    for (const index of this.chunks.keys()) if (index >= meta.chunks) return this.fail("Snapshot chunk index exceeds declared count");
    for (const [seq, item] of this.tail) if (seq <= meta.seq) this.removeTail(seq, item);
    this.tryInstall();
  }

  chunk(index: number, bytes: Uint8Array): void {
    if (this.phase === "closed") return;
    if (this.phase !== "waiting" && this.phase !== "snapshot") return this.fail("Snapshot chunk outside a transfer");
    if (!Number.isSafeInteger(index) || index < 0 || index >= MAX_PENDING_ITEMS || bytes.length < 1 || bytes.length > MAX_CHUNK_BYTES ||
        (this.meta !== null && index >= this.meta.chunks)) return this.fail("Invalid snapshot chunk");
    const old = this.chunks.get(index);
    if (old !== undefined) {
      if (old.length !== bytes.length || old.some((byte, i) => byte !== bytes[i])) this.fail("Conflicting snapshot chunk");
      return;
    }
    if (this.chunkBytes + bytes.length > SNAPSHOT_MAX_BYTES || this.chunks.size >= MAX_PENDING_ITEMS) return this.fail("Snapshot exceeds its byte bound");
    this.chunks.set(index, bytes);
    this.chunkBytes += bytes.length;
    this.tryInstall();
  }

  event(item: StreamEvent): void {
    if (this.phase === "closed") return;
    if (!Number.isSafeInteger(item.seq) || item.seq < 0) return this.fail("Invalid terminal sequence");
    if (item.seq <= this.parsed || (this.meta !== null && item.seq <= this.meta.seq)) return;
    const old = this.tail.get(item.seq);
    if (old !== undefined) {
      const same = old.kind === item.kind && (old.kind === "output" && item.kind === "output"
        ? old.bytes.length === item.bytes.length && old.bytes.every((byte, i) => byte === item.bytes[i])
        : old.kind === "resize" && item.kind === "resize" && old.cols === item.cols && old.rows === item.rows);
      if (!same) this.fail("Conflicting terminal sequence");
      return;
    }
    const bytes = item.kind === "output" ? item.bytes.length : 0;
    if (bytes > MAX_OUTPUT_BYTES || this.tailBytes + bytes > TERMINAL_WINDOW_BYTES || this.tail.size >= MAX_PENDING_ITEMS) {
      return this.restart("Terminal viewer fell behind; restoring from snapshot");
    }
    this.tail.set(item.seq, item);
    this.tailBytes += bytes;
    this.pump();
  }

  end(seq: number, finish: () => void): void {
    if (this.phase === "closed") return;
    this.exit = { seq, finish };
    this.pump();
  }

  resync(): void { this.restart("Terminal stream resynchronized"); }

  private removeTail(seq: number, item: StreamEvent): void {
    this.tail.delete(seq);
    if (item.kind === "output") this.tailBytes -= item.bytes.length;
  }

  private tryInstall(): void {
    const meta = this.meta;
    if (this.phase !== "snapshot" || meta === null || this.chunks.size !== meta.chunks) return;
    // Retain only the newest bounded transfer while an older write drains.
    // Queuing a closure per resync would retain one full payload per closure.
    if (this.installing || this.working) return;
    if (this.chunkBytes !== meta.bytes) return this.fail("Snapshot byte count differs from metadata");
    const payload = new Uint8Array(meta.bytes);
    let offset = 0;
    for (let index = 0; index < meta.chunks; index += 1) {
      const chunk = this.chunks.get(index);
      if (chunk === undefined) return;
      payload.set(chunk, offset);
      offset += chunk.length;
    }
    const generation = this.generation;
    this.phase = "installing";
    this.installing = true;
    this.meta = null;
    this.chunks.clear();
    this.chunkBytes = 0;
    this.work = this.work.then(async () => {
      if (!this.current(generation)) return;
      this.options.terminal.resize(meta.cols, meta.rows);
      // ClientBinding validates the SHA before reset/write, then resolves only
      // after xterm's write callback. Tail remains queued throughout that await.
      await this.options.binding.install({ meta, payload }, { cols: meta.cols, rows: meta.rows });
      if (!this.current(generation)) return;
      this.parsed = meta.seq;
      this.phase = "live";
      this.faithfulSnapshot = meta.fidelity === "declared" && meta.approximations.length === 0 && meta.scrollback_dropped_rows === 0;
      this.options.acknowledge(meta.seq);
      if (meta.fidelity === "gap" || meta.approximations.length || meta.scrollback_dropped_rows > 0) {
        this.options.gap(`Terminal history incomplete (${meta.approximations.join(", ") || meta.fidelity})`);
      }
      this.options.ready(this.faithfulSnapshot);
    }).catch(() => {
      if (this.current(generation)) this.fail("Snapshot failed verification");
    }).finally(() => {
      this.installing = false;
      this.tryInstall();
      this.pump();
    });
  }

  private current(generation: number): boolean { return this.phase !== "closed" && generation === this.generation; }

  private pump(): void {
    if (this.phase !== "live" || this.working || this.installing) return;
    this.working = true;
    const generation = this.generation;
    this.work = this.work.then(async () => {
      while (this.current(generation) && this.phase === "live") {
        for (const [seq, item] of this.tail) if (seq <= this.parsed) this.removeTail(seq, item);
        const next = this.tail.get(this.parsed + 1);
        if (next === undefined) {
          if (this.exit !== null && this.exit.seq <= this.parsed + 1) {
            const finish = this.exit.finish;
            this.exit = null;
            finish();
          } else if (this.tail.size || (this.exit !== null && this.exit.seq > this.parsed + 1)) this.restart("Terminal sequence gap");
          return;
        }
        this.activeParse = { generation, seq: next.seq };
        const outcome = this.options.binding.apply(next);
        if (outcome === "gap") return this.restart("Terminal sequence gap");
        await this.options.binding.drain();
        // drain resolves in the write callback before onParsed's promise
        // continuation. Let that continuation publish its acknowledgement.
        await Promise.resolve();
        if (!this.current(generation)) return;
        this.parsed = next.seq;
        this.removeTail(next.seq, next);
        // A tail replay may name bytes parsed on the previous connection.
        // No new write is needed; drain proves that earlier callback finished.
        if (outcome === "duplicate") this.options.acknowledge(next.seq);
        this.activeParse = null;
      }
    }).catch(() => { if (this.current(generation)) this.fail("Terminal render failed"); }).finally(() => {
      this.working = false;
      if (this.activeParse?.generation === generation) this.activeParse = null;
      this.tryInstall();
      if (this.tail.size && this.phase === "live") this.pump();
    });
  }

  private fail(reason: string): void {
    if (this.phase === "closed") return;
    this.begin();
    this.options.gap(reason);
    this.options.snapshot();
  }

  private restart(reason: string): void {
    if (this.phase === "closed") return;
    this.begin();
    this.options.gap(reason);
    this.options.reattach();
  }

  async dispose(): Promise<void> {
    this.begin();
    this.phase = "closed";
    // An install may be between SHA verification and xterm's callback. Keep
    // the terminal alive until it settles; obsolete work cannot acknowledge.
    await this.work;
    this.parsedListener.dispose();
    this.options.binding.dispose();
  }
}
