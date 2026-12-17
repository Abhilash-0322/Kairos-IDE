// M2 section 8.2: one ring of events per session, serving as tail buffer and
// model queue at once. seq starts at 1 and increases by exactly 1 (rule O1).
import { RING_EVENT_OVERHEAD } from "@kairos/ksp/pty";

export type Dims = { cols: number; rows: number };
export type ExitRecord = {
  reason: "exited" | "terminated" | "killed" | "host_drain";
  exit_code: number | null;
  signal: string | null;
  output_complete: boolean | null;
  tree_clean: boolean | null;
  survivors: number[];
  final_seq: number;
};

export type RingEvent =
  | { seq: number; kind: "output"; size: number; cum: number; payload: Buffer }
  | { seq: number; kind: "resize"; size: number; cum: number; dims: Dims }
  | { seq: number; kind: "exit"; size: number; cum: number; exit: ExitRecord };

type NewEvent =
  | { kind: "output"; payload: Buffer }
  | { kind: "resize"; dims: Dims }
  | { kind: "exit"; exit: ExitRecord };

export class Ring {
  private events: RingEvent[] = [];
  private start = 0;
  private bytesHeld = 0;
  private cumHead = 0;
  private cumBeforeOldest = 0;
  head = 0;
  /** Dimensions in force at the oldest retained event (M2 section 9, "Open and close"). */
  dimsAtOldest: Dims;
  readonly capacity: number;

  constructor(capacity: number, initial: Dims) {
    this.capacity = capacity;
    this.dimsAtOldest = initial;
  }

  get oldest(): number {
    return this.start < this.events.length ? (this.events[this.start] as RingEvent).seq : this.head + 1;
  }

  get bytes(): number {
    return this.bytesHeld;
  }

  /** Cumulative bytes through seq; seq may be oldest - 1 or later. */
  cumThrough(seq: number): number {
    if (seq <= 0) {
      return 0;
    }
    if (seq >= this.head) {
      return this.cumHead;
    }
    if (seq < this.oldest) {
      return this.cumBeforeOldest;
    }
    return (this.get(seq) as RingEvent).cum;
  }

  /** Bytes from a pointer (events through `seq` consumed) to the head. */
  distance(seq: number): number {
    return this.cumHead - this.cumThrough(seq);
  }

  get(seq: number): RingEvent | undefined {
    if (seq < this.oldest || seq > this.head) {
      return undefined;
    }
    return this.events[this.start + (seq - this.oldest)];
  }

  /**
   * Appends one event. Evicts the oldest events to stay within capacity, but
   * never one after `protectedThrough` (rule F1). Returns the evicted range.
   */
  append(event: NewEvent, protectedThrough: number): { seq: number; evictedThrough: number } {
    const payloadSize = event.kind === "output" ? event.payload.length : 0;
    const size = payloadSize + RING_EVENT_OVERHEAD;
    let evictedThrough = 0;
    while (this.bytesHeld + size > this.capacity && this.start < this.events.length) {
      const first = this.events[this.start] as RingEvent;
      if (first.seq > protectedThrough) {
        break;
      }
      this.evictFirst();
      evictedThrough = first.seq;
    }
    this.head += 1;
    this.cumHead += size;
    this.bytesHeld += size;
    this.events.push({ ...event, seq: this.head, size, cum: this.cumHead } as RingEvent);
    return { seq: this.head, evictedThrough };
  }

  private evictFirst(): void {
    const first = this.events[this.start] as RingEvent;
    if (first.kind === "resize") {
      this.dimsAtOldest = first.dims;
    }
    this.bytesHeld -= first.size;
    this.cumBeforeOldest = first.cum;
    this.start += 1;
    if (this.start > 1024 && this.start * 2 > this.events.length) {
      this.events = this.events.slice(this.start);
      this.start = 0;
    }
  }

  /** Drops every event; the session keeps its counters but no longer serves a stream. */
  clear(): void {
    while (this.start < this.events.length) {
      this.evictFirst();
    }
  }
}
