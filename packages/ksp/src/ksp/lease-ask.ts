// A view's requests for the writer lease (M15 section 5.3, KAI-240). kairosd takes the lease itself to
// type a message or a scheduled prompt, and gives it back after the Enter, half a second later. The
// view's bridge waits for that and keeps what the user types meanwhile. Any other holder keeps the
// lease: nothing here sends `takeover` unless the view asked for it.

export const LEASE_RETRY_MS = 250;
/** About 3 s of waiting for kairosd; then the keys typed meanwhile are dropped and the view is told. */
export const LEASE_KEEP_TRIES = 12;
/** Asking goes on for the longest delivery (two 15 s waits for the host), so the view recovers by itself. */
export const LEASE_MAX_TRIES = 140;
/** Between a delivery's Enter and the keys typed during it, so the agent cannot read them as one paste. */
export const LEASE_SETTLE_MS = 120;

export interface LeaseAskPort<Fence> {
  /** Sends lease.acquire; calls one of the two once it is answered. */
  acquire(takeover: boolean, granted: (leaseGen: number) => void, refused: (code: string, details?: Record<string, unknown>) => void): void;
  granted(leaseGen: number): void;
  /** The view does not have the lease: drop its input and tell it. `fence`: the refusal that took it away. */
  lost(code: string, fence: Fence | null): void;
  /** The settle time is over: input may go out. */
  settled(): void;
}

export class LeaseAsk<Fence> {
  private current: { fence: Fence | null; tries: number } | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private settle: ReturnType<typeof setTimeout> | null = null;
  /** Raised by stop(): an answer to anything asked before it no longer counts. */
  private era = 0;
  private readonly port: LeaseAskPort<Fence>;

  constructor(port: LeaseAskPort<Fence>) { this.port = port; }

  /** A request is out or will be repeated, so the lease can still arrive. */
  get asking(): boolean { return this.current !== null; }
  /** An answer is still out, so input typed now is kept for it. */
  get keeping(): boolean { return this.current !== null && this.current.tries < LEASE_KEEP_TRIES; }
  /** The lease is back, but the agent may still be reading the delivery's Enter. */
  get settling(): boolean { return this.settle !== null; }

  /** The view asks: it opened, or a person took control or sent something. */
  ask(takeover: boolean, fence: Fence | null = null): void {
    this.clearRetry();
    const mine = { fence, tries: 0 }, era = this.era;
    this.current = mine;
    const send = () => this.port.acquire(takeover, (leaseGen) => {
      if (era !== this.era) return;
      this.clearRetry();
      this.current = null;
      if (mine.fence !== null || mine.tries > 0) {
        if (this.settle !== null) clearTimeout(this.settle);
        this.settle = setTimeout(() => { this.settle = null; this.port.settled(); }, LEASE_SETTLE_MS);
      }
      this.port.granted(leaseGen);
    }, (code, details) => {
      if (this.current !== mine) return; // A later request answers instead.
      const told = mine.tries >= LEASE_KEEP_TRIES;
      mine.tries += 1;
      const again = code === "E_LEASE_HELD" && details?.["holder"] === "kairosd" && mine.tries < LEASE_MAX_TRIES;
      if (again) this.retry = setTimeout(() => { this.retry = null; send(); }, LEASE_RETRY_MS);
      else this.current = null;
      if (!told && !this.keeping) this.port.lost(code, mine.fence);
    });
    send();
  }

  /** kairosd refused the view's input or resize: another writer took the lease. Often it was kairosd, and it is done. */
  fenced(fence: Fence): void {
    if (this.current !== null) this.current.fence ??= fence;
    else this.ask(false, fence);
  }

  /** Nothing is wanted any more. A grant still under way is ignored; closing the connection gives it back. */
  stop(): void {
    this.era += 1;
    this.clearRetry();
    this.current = null;
    if (this.settle !== null) clearTimeout(this.settle);
    this.settle = null;
  }

  private clearRetry(): void {
    if (this.retry !== null) clearTimeout(this.retry);
    this.retry = null;
  }
}
