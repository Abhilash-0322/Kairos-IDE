// The capture engine around the P4 placement pipeline (M6 section 4.1): a gate
// that reads the `capture.enabled` toggle per item, a bounded low-priority
// queue, and the explicit `data.place` entry that skips both. The pipeline
// stages themselves live in ../placement (KAI-025); this module owns the gate,
// the queue, and receipt fan-out. Capture never blocks agent work: `capture`
// returns after the enqueue, and items drain one at a time off the caller's
// path. Every item ends in exactly one receipt (M6 section 4.4).

import { setImmediate } from "node:timers";
import { makeReceipt, placeExplicit, runPipeline } from "../placement/pipeline.js";
import type { CaptureItem, PlaceRequest, PlacementContext, PlacementReceipt, Placer } from "../placement/types.js";

/** Queue bound (M6 section 4.1). Overflow drops the oldest item with a receipt. */
export const CAPTURE_QUEUE_LIMIT = 1000;

export type CaptureEngineOptions = {
  placer: Placer;
  context: PlacementContext;
  /**
   * The `capture.enabled` setting, read again for every item, so a toggle
   * takes effect on the next captured item with no restart (M6-C11).
   * Omitted means on, the default. A read that throws fails closed: the item
   * is skipped, not captured.
   */
  isEnabled?: () => boolean;
  /** Receives every receipt: placed, duplicate, rejected, failed, skipped, dropped. */
  onReceipt?: (receipt: PlacementReceipt) => void;
};

export type CaptureEngine = {
  /** Queue one capture item. Returns after the enqueue; the item drains off the caller's path. */
  capture(item: CaptureItem): void;
  /** Explicit `data.place`: skips the gate and `classify`, enters at `validate`, and works with capture off. */
  place(request: PlaceRequest): Promise<PlacementReceipt>;
  /** Items dropped by queue overflow so far (M10 section 6's `capture.drops`). */
  readonly drops: number;
  /** Resolves when every queued or in-flight item has its receipt. */
  drain(): Promise<void>;
};

export function createCaptureEngine(options: CaptureEngineOptions): CaptureEngine {
  const { placer, context } = options;
  const queue: CaptureItem[] = [];
  const waiters = new Set<() => void>();
  let drops = 0;
  let pumping = false;

  const emit = (receipt: PlacementReceipt): void => options.onReceipt?.(receipt);

  function enabled(): boolean {
    if (!options.isEnabled) return true;
    try {
      return options.isEnabled();
    } catch {
      return false;
    }
  }

  function settle(): void {
    if (queue.length > 0 || pumping) return;
    for (const resolve of [...waiters]) resolve();
    waiters.clear();
  }

  async function pump(): Promise<void> {
    if (pumping) return;
    pumping = true;
    try {
      let item: CaptureItem | undefined;
      while ((item = queue.shift()) !== undefined) {
        const receipt = enabled()
          ? await runPipeline(placer, item, context)
          : makeReceipt(placer.id, item.item_id, "gate", "skipped", { code: "R_CAPTURE_OFF", reason: "capture.enabled is off." });
        emit(receipt);
      }
    } finally {
      pumping = false;
      settle();
    }
  }

  return {
    capture(item: CaptureItem): void {
      if (queue.length >= CAPTURE_QUEUE_LIMIT) {
        const oldest = queue.shift();
        if (oldest) {
          drops += 1;
          emit(
            makeReceipt(placer.id, oldest.item_id, "queue", "dropped", {
              code: "R_QUEUE_OVERFLOW",
              reason: `The capture queue holds ${CAPTURE_QUEUE_LIMIT} items; the oldest was dropped.`,
            }),
          );
        }
      }
      queue.push(item);
      setImmediate(() => void pump());
    },
    place(request: PlaceRequest): Promise<PlacementReceipt> {
      return placeExplicit(placer, request, context);
    },
    get drops(): number {
      return drops;
    },
    drain(): Promise<void> {
      if (queue.length === 0 && !pumping) return Promise.resolve();
      return new Promise<void>((resolve) => waiters.add(resolve));
    },
  };
}
