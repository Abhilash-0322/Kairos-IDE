// M18 interim change detection (KAI-091 contract): a visible document polls
// file.stat at most every 2 s until file.watch exists. The next poll is armed
// only after the previous stat settles, so requests never overlap and never
// run closer than the interval. Hidden documents do not poll.
import type { FileStat } from "../api/files.js";
import { realTimers, type Timers } from "../workbench/layout.js";

export const STAT_INTERVAL_MS = 2_000;

export type WatchChange = { kind: "changed"; stat: FileStat } | { kind: "deleted"; stat: FileStat };

export class DocumentWatcher {
  private visible = false;
  private revision: string | null = null;
  private handle: unknown = null;
  private inFlight = false;
  private disposed = false;
  private readonly stat: () => Promise<FileStat | undefined>;
  private readonly onChange: (change: WatchChange) => void;
  private readonly timers: Timers;
  private readonly intervalMs: number;

  constructor(opts: { stat: () => Promise<FileStat | undefined>; onChange: (change: WatchChange) => void; timers?: Timers; intervalMs?: number }) {
    this.stat = opts.stat;
    this.onChange = opts.onChange;
    this.timers = opts.timers ?? realTimers;
    // The contract caps polling at one stat per 2 s; a shorter interval is refused.
    this.intervalMs = Math.max(STAT_INTERVAL_MS, opts.intervalMs ?? STAT_INTERVAL_MS);
  }

  /** The disk revision the viewer shows now; null before the first read. */
  setRevision(revision: string | null): void {
    this.revision = revision;
    this.arm();
  }

  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    if (!visible) this.disarm();
    else this.arm();
  }

  dispose(): void {
    this.disposed = true;
    this.disarm();
  }

  private disarm(): void {
    if (this.handle !== null) this.timers.clearTimeout(this.handle);
    this.handle = null;
  }

  private arm(): void {
    if (this.disposed || !this.visible || this.revision === null || this.handle !== null || this.inFlight) return;
    this.handle = this.timers.setTimeout(() => { this.handle = null; void this.tick(); }, this.intervalMs);
  }

  private async tick(): Promise<void> {
    if (this.disposed || !this.visible) return;
    this.inFlight = true;
    const known = this.revision;
    let stat: FileStat | undefined;
    try {
      stat = await this.stat();
    } catch {
      stat = undefined; // A failed stat retries on the next interval.
    } finally {
      this.inFlight = false;
    }
    if (this.disposed) return;
    if (stat !== undefined && known !== null && known === this.revision) {
      if (!stat.exists) this.onChange({ kind: "deleted", stat });
      else if (stat.disk_revision !== null && stat.disk_revision !== known) this.onChange({ kind: "changed", stat });
    }
    this.arm();
  }
}
