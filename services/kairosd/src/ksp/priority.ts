// Responses and recovery signals have reserved capacity. Durable event rows are
// cursor-paced by EventHub, so P2 never creates another queue in this sender.
export type PriorityClass = "P0" | "P1" | "P2" | "P3";
export const EVENT_PRIORITY: Readonly<Record<string, PriorityClass>> = Object.freeze({
  "connection.error": "P0", "daemon.state": "P0", "terminal.input_ack": "P0",
  "terminal.resized": "P0", "terminal.exit": "P0", "terminal.resync": "P0",
  "event.overrun": "P0", "session.state": "P1", event: "P2", "agent.report": "P2", "usage.record": "P3",
});
export function priorityOf(type: string): PriorityClass { return EVENT_PRIORITY[type] ?? "P0"; }
export function coalesceKey(type: string, body: object): string | null {
  const id = (body as { session_id?: unknown }).session_id;
  return typeof id === "string" ? JSON.stringify([type, id]) : null;
}
export interface PriorityTransport {
  readonly writable: boolean;
  readonly bufferedBytes: number;
  /** True is acceptance, including a socket write that returns false for backpressure. */
  write(frame: Buffer): boolean;
  /** Explicit connection failure when bounded non-lossy traffic cannot be retained. */
  fail(reason: string): void;
}
export type EventOffer = "sent" | "queued" | "backpressured" | "dropped" | "closed";
export class EventPriorityQueue {
  readonly #transport: PriorityTransport;
  readonly #budget: number;
  readonly #pending = new Map<string, Buffer>();
  #bytes = 0;
  #closed = false;
  readonly stats = { coalesced: 0, dropped: 0 };
  constructor(transport: PriorityTransport, budget: number) {
    if (!Number.isSafeInteger(budget) || budget < 1) throw new Error("invalid event send budget");
    this.#transport = transport; this.#budget = budget;
  }
  get pendingBytes(): number { return this.#bytes; }
  get pendingCount(): number { return this.#pending.size; }
  #write(frame: Buffer): EventOffer {
    if (!this.#transport.write(frame)) { this.close(); return "closed"; }
    return "sent";
  }
  /** frame is already schema-checked and encoded by the existing KSP server. */
  offer(type: string, body: object, frame: Buffer): EventOffer {
    if (this.#closed || !this.#transport.writable) { this.close(); return "closed"; }
    const priority = priorityOf(type);
    if (priority === "P0") return this.#write(frame);
    this.flush();
    if (this.#closed) return "closed";
    const blocked = this.#transport.bufferedBytes >= this.#budget || this.#pending.size > 0;
    if (priority === "P1") {
      if (!blocked) return this.#write(frame);
      const key = coalesceKey(type, body);
      const previous = key === null ? undefined : this.#pending.get(key);
      const bytes = this.#bytes - (previous?.byteLength ?? 0) + frame.byteLength;
      if (key === null || bytes > this.#budget) {
        this.close(); this.#transport.fail("bounded state event queue full"); return "closed";
      }
      if (previous) this.stats.coalesced += 1;
      // Copy only queued bytes: caller mutation cannot change a pending state frame.
      this.#pending.set(key, Buffer.from(frame)); this.#bytes = bytes; return "queued";
    }
    if (blocked) {
      if (priority === "P3") { this.stats.dropped += 1; return "dropped"; }
      return "backpressured";
    }
    return this.#write(frame);
  }
  /** Root invokes on socket drain. One queued frame may cross the socket budget. */
  flush(): void {
    while (!this.#closed && this.#transport.writable && this.#transport.bufferedBytes < this.#budget && this.#pending.size > 0) {
      const next = this.#pending.entries().next().value;
      if (!next) return;
      const [key, frame] = next;
      if (this.#write(frame) !== "sent") return;
      this.#pending.delete(key); this.#bytes -= frame.byteLength;
    }
  }
  close(): void { this.#closed = true; this.#pending.clear(); this.#bytes = 0; }
}
