// One ordered attach stream. No VT byte is installed until the complete snapshot
// has passed key/dimensions/format/size/chunk/SHA checks. Network arrival may
// precede the response, and stdout completion may lag both metadata and tail.
import { createHash } from "node:crypto";
import { BIN, KSP_LIMITS, kspRegistry, type BinaryFrame } from "@kairos/ksp/ksp";
import type { Key } from "./attach.js";

export const MAX_ATTACH_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_PENDING_ITEMS = MAX_ATTACH_BUFFER_BYTES / 64;
type Snapshot = Key & { format: number; seq: number; bytes: number; chunks: number; sha256: string; cols: number; rows: number; fidelity: string; approximations: string[]; scrollback_dropped_rows: number };
type Item = { seq: number; bytes: Buffer; kind: "output" | "resize" };
export interface AttachOutputOptions {
  write(bytes: Buffer, done: (error?: Error | null) => void): void;
  /** Reset/size the actual viewer only after whole-payload validation. */
  prepare(snapshot: Readonly<{ cols: number; rows: number }>): Promise<void>;
  acknowledge(seq: number): void;
  failed(error: Error): void;
  reattach(): void;
  notice(message: string): void;
}
export class AttachOutput {
  readonly #key: Key;
  readonly #options: AttachOutputOptions;
  #phase: "waiting" | "snapshot" | "installing" | "live" | "closed" = "waiting";
  #snapshot: Snapshot | null = null;
  #chunks = new Map<number, Buffer>();
  #tail = new Map<number, Item>();
  #active: Item | null = null;
  #bytes = 0;
  #tailBytes = 0;
  #seq = 0;
  #running = false;
  #gapScheduled = false;
  #lastGap: number | null = null;
  #ready: Promise<boolean>;
  #readyResolve: ((value: boolean) => void) | null = null;
  #drains: ((value: boolean) => void)[] = [];
  #exit: { seq: number; finish: () => void } | null = null;

  constructor(key: Key, options: AttachOutputOptions) {
    this.#key = key; this.#options = options;
    this.#ready = new Promise((resolve) => { this.#readyResolve = resolve; });
  }
  get sequence(): number { return this.#seq; }
  get closed(): boolean { return this.#phase === "closed"; }
  get ready(): boolean { return this.#phase === "live"; }
  begin(): void {
    if (this.closed) return;
    if (this.#phase !== "live") return this.#fail(new Error("an earlier snapshot transfer is still pending"));
    this.#phase = "waiting"; this.#gapScheduled = false;
    this.#ready = new Promise((resolve) => { this.#readyResolve = resolve; });
  }
  async response(body: Record<string, unknown>): Promise<boolean> {
    if (this.closed) return false;
    try {
      if (this.#phase !== "waiting") throw new Error("duplicate attach metadata");
      const violation = kspRegistry().validateBody("session.attach", "response", body);
      if (violation) throw new Error(`invalid attach metadata: ${violation.pointer} ${violation.keyword}`);
      if (body["mode"] === "tail") {
        if (body["snapshot"] !== null || this.#chunks.size) throw new Error("tail response cannot contain snapshot bytes");
        const start = body["first_seq"] as number;
        if (start > this.#seq + 1) this.#options.notice(`retained tail starts at ${start}; earlier output is unavailable`);
        this.#seq = Math.max(this.#seq, start - 1); this.#dropCovered();
        this.#phase = "live"; this.#resolveReady(true);
      } else {
        const meta = body["snapshot"] as Snapshot | null;
        if (!meta || meta.session_id !== this.#key.session_id || meta.runtime_epoch !== this.#key.runtime_epoch || meta.format !== 1) throw new Error("snapshot key or format does not match this attach");
        const dims = body["dims"] as { cols: number; rows: number };
        if (dims.cols !== meta.cols || dims.rows !== meta.rows) throw new Error("snapshot metadata dimensions differ from attach dimensions");
        if (!Number.isSafeInteger(meta.bytes) || meta.bytes < 1 || meta.bytes > MAX_ATTACH_BUFFER_BYTES || !Number.isSafeInteger(meta.chunks) || meta.chunks < 1 || meta.chunks > meta.bytes || meta.chunks > MAX_PENDING_ITEMS) throw new Error("snapshot exceeds the existing buffer bound or has invalid chunk counts");
        if (!/^[a-f0-9]{64}$/.test(meta.sha256) || !Number.isSafeInteger(meta.seq) || meta.seq < this.#seq || (this.#active !== null && meta.seq < this.#active.seq) || body["first_seq"] !== meta.seq + 1) throw new Error("snapshot hash declaration or sequence cut is invalid");
        this.#snapshot = meta; this.#phase = "snapshot";
        for (const index of this.#chunks.keys()) if (index >= meta.chunks) throw new Error("snapshot chunk index exceeds its declared count");
        this.#dropCovered(meta.seq); this.#validateSnapshot();
      }
      this.#kick();
    } catch (error) { this.#fail(error); }
    return this.#ready;
  }
  frame(frame: BinaryFrame): void {
    if (this.closed || frame.sessionId !== this.#key.session_id || frame.runtimeEpoch !== this.#key.runtime_epoch) return;
    try {
      if (frame.binType === BIN.snapshot_chunk) {
        if (this.#phase !== "waiting" && this.#phase !== "snapshot") throw new Error("snapshot chunk outside an active attach transfer");
        const index = frame.position;
        if (!Number.isSafeInteger(index) || index < 0 || index >= MAX_PENDING_ITEMS || frame.payload.length < 1 || frame.payload.length > KSP_LIMITS.max_snapshot_chunk) throw new Error("invalid snapshot chunk index or size");
        const old = this.#chunks.get(index);
        if (old) { if (!old.equals(frame.payload)) throw new Error("conflicting duplicate snapshot chunk"); return; }
        if (this.#snapshot && index >= this.#snapshot.chunks) throw new Error("snapshot chunk exceeds declared count");
        this.#reserve(frame.payload.length); this.#chunks.set(index, frame.payload); this.#validateSnapshot();
      } else if (frame.binType === BIN.output) {
        if (frame.payload.length > KSP_LIMITS.max_output_payload) throw new Error("output frame exceeds the protocol bound");
        this.#add({ seq: frame.position, bytes: frame.payload, kind: "output" });
      }
      this.#kick();
    } catch (error) { this.#fail(error); }
  }
  resized(seq: number): void {
    if (this.closed) return;
    try { this.#add({ seq, bytes: Buffer.alloc(0), kind: "resize" }); this.#kick(); } catch (error) { this.#fail(error); }
  }
  end(seq: number, finish: () => void): void {
    if (this.closed) return;
    if (!Number.isSafeInteger(seq) || seq < 0) return this.#fail(new Error("invalid terminal exit sequence"));
    this.#exit = { seq, finish }; this.#kick();
  }
  drain(): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    if (this.#phase === "live" && !this.#running && this.#tail.size === 0) return Promise.resolve(true);
    return new Promise((resolve) => { this.#drains.push(resolve); });
  }
  close(): void {
    if (this.closed) return;
    this.#phase = "closed"; this.#chunks.clear(); this.#tail.clear(); this.#bytes = 0; this.#tailBytes = 0; this.#exit = null;
    this.#resolveReady(false); for (const resolve of this.#drains.splice(0)) resolve(false);
  }
  #resolveReady(value: boolean): void { this.#readyResolve?.(value); this.#readyResolve = null; }
  #fail(error: unknown): void { if (this.closed) return; this.close(); this.#options.failed(error instanceof Error ? error : new Error(String(error))); }
  #reserve(size: number, tail = false): void {
    if (tail && this.#tailBytes + size > KSP_LIMITS.client_window) throw new Error("attach tail exceeds the existing client_window bound");
    if (this.#bytes + size > MAX_ATTACH_BUFFER_BYTES || this.#chunks.size + this.#tail.size >= MAX_PENDING_ITEMS) throw new Error("attach output exceeds the existing 8 MiB buffer bound");
    this.#bytes += size;
    if (tail) this.#tailBytes += size;
  }
  #add(item: Item): void {
    if (!Number.isSafeInteger(item.seq) || item.seq < 0) throw new Error("invalid terminal stream sequence");
    if (item.seq <= this.#seq || (this.#snapshot && item.seq <= this.#snapshot.seq)) return;
    const old = this.#tail.get(item.seq) ?? (this.#active?.seq === item.seq ? this.#active : undefined);
    if (old) { if (old.kind !== item.kind || !old.bytes.equals(item.bytes)) throw new Error("conflicting duplicate terminal sequence"); return; }
    this.#reserve(item.bytes.length, true); this.#tail.set(item.seq, item);
  }
  #dropCovered(cut = this.#seq): void {
    for (const [seq, item] of this.#tail) if (seq <= cut) { this.#bytes -= item.bytes.length; this.#tailBytes -= item.bytes.length; this.#tail.delete(seq); }
  }
  #validateSnapshot(): void {
    const meta = this.#snapshot;
    if (this.#phase !== "snapshot" || !meta || this.#chunks.size !== meta.chunks) return;
    const hash = createHash("sha256"); let bytes = 0;
    for (let index = 0; index < meta.chunks; index++) { const part = this.#chunks.get(index); if (!part) throw new Error("missing snapshot chunk"); bytes += part.length; hash.update(part); }
    if (bytes !== meta.bytes || hash.digest("hex") !== meta.sha256) throw new Error("snapshot bytes or SHA-256 do not match metadata; nothing installed");
    if (meta.fidelity === "gap" || meta.approximations.length || meta.scrollback_dropped_rows > 0) this.#options.notice(`snapshot fidelity ${meta.fidelity}; approximations: ${meta.approximations.join(", ") || "none"}; dropped scrollback rows: ${meta.scrollback_dropped_rows}`);
    this.#phase = "installing";
  }
  #write(bytes: Buffer): Promise<void> {
    return new Promise((resolve, reject) => { try { this.#options.write(bytes, (error) => error ? reject(error) : resolve()); } catch (error) { reject(error); } });
  }
  #kick(): void {
    if (this.closed || this.#running || (this.#phase !== "installing" && this.#phase !== "live")) return;
    this.#running = true;
    void this.#flush().catch((error: unknown) => this.#fail(error)).finally(() => {
      this.#running = false;
      if (this.closed) return;
      if (this.#phase === "installing" || (this.#phase === "live" && this.#tail.has(this.#seq + 1))) this.#kick();
      else if (this.#phase === "live" && this.#tail.size === 0) for (const resolve of this.#drains.splice(0)) resolve(true);
    });
  }
  async #flush(): Promise<void> {
    while (!this.closed) {
      if (this.#phase === "installing") {
        const meta = this.#snapshot!;
        // All chunks have already passed one complete SHA check. Transfer their
        // buffers to stdout one at a time, with no second 8 MiB concatenation.
        await this.#options.prepare(meta); if (this.closed) return;
        for (let index = 0; index < meta.chunks; index++) {
          const bytes = this.#chunks.get(index)!; this.#chunks.delete(index);
          await this.#write(bytes); if (this.closed) return; this.#bytes -= bytes.length;
        }
        this.#seq = meta.seq; this.#snapshot = null; this.#phase = "live"; this.#lastGap = null;
        this.#options.acknowledge(this.#seq); this.#resolveReady(true); this.#dropCovered();
      }
      if (this.#phase !== "live") return;
      const item = this.#tail.get(this.#seq + 1);
      if (item) {
        this.#tail.delete(item.seq); this.#active = item;
        if (item.kind === "output") await this.#write(item.bytes);
        if (this.closed) return;
        this.#bytes -= item.bytes.length; this.#tailBytes -= item.bytes.length; this.#active = null; this.#seq = Math.max(this.#seq, item.seq); this.#lastGap = null;
        this.#options.acknowledge(item.seq); continue;
      }
      if (this.#exit && this.#exit.seq <= this.#seq + 1) { const exit = this.#exit; this.#exit = null; exit.finish(); return; }
      if (this.#tail.size || (this.#exit && this.#exit.seq > this.#seq + 1)) {
        if (!this.#gapScheduled) {
          this.#gapScheduled = true;
          queueMicrotask(() => {
            if (this.closed || this.#phase !== "live") return;
            this.#gapScheduled = false;
            if (this.#tail.has(this.#seq + 1)) { this.#kick(); return; }
            if (this.#lastGap === this.#seq) return; // One repair per cut; later replay frames may still be in flight.
            this.#lastGap = this.#seq; this.#options.reattach();
          });
        }
      }
      return;
    }
  }
}
