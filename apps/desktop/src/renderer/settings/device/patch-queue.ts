// KAI-306: saves to another device, one at a time. A color or slider drag changes a setting many times
// a second; the queue keeps only the latest value of each and sends the next batch after the last
// one is answered, so an older answer never lands on top of a newer change.
export class PatchQueue<T extends object> {
  readonly #send: (patch: T) => Promise<void>;
  readonly #delayMs: number;
  #waiting: Partial<T> = {};
  #sending: Partial<T> = {};
  #busy = false;
  #timer: ReturnType<typeof setTimeout> | null = null;

  /** `send` reports its own failure; a rejection only ends that batch. */
  constructor(send: (patch: T) => Promise<void>, delayMs = 150) {
    this.#send = send;
    this.#delayMs = delayMs;
  }

  /** Changes not saved yet, to show over the saved values. */
  get unsaved(): Partial<T> { return { ...this.#sending, ...this.#waiting }; }

  add(patch: Partial<T>): void {
    this.#waiting = { ...this.#waiting, ...patch };
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => { void this.flush(); }, this.#delayMs);
  }

  /** Sends what waits now; also called when the page goes away, so a last change is not lost. */
  async flush(): Promise<void> {
    if (this.#timer !== null) { clearTimeout(this.#timer); this.#timer = null; }
    if (this.#busy) return;
    this.#busy = true;
    try {
      while (Object.keys(this.#waiting).length > 0) {
        this.#sending = this.#waiting;
        this.#waiting = {};
        try { await this.#send(this.#sending as T); } catch { /* The sender reported it. */ }
        this.#sending = {};
      }
    } finally { this.#busy = false; }
  }
}
