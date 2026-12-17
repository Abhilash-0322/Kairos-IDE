// M5 section 9 fault points. KAIROS_FAULT=<point>:<nth> SIGKILLs the whole process the nth
// time execution reaches <point>. Points are armed only when the storage is opened with
// `faultPoints: true`; production callers never pass it, so the env variable alone does nothing.

// S1 to S4 (M21-C2, KAI-193): sync apply steps; S1-S3 in services/kairosd/src/sync/store.ts, S4
// (committed, reactions not yet run) in services/kairosd/src/sync/engine.ts.
export const FAULT_POINTS = ["F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "J1", "J2", "J3", "J4", "S1", "S2", "S3", "S4"] as const;
export type FaultPoint = (typeof FAULT_POINTS)[number];

let armed: { point: string; nth: number } | null = null;
let hits = 0;

export function parseFault(spec: string | undefined): { point: FaultPoint; nth: number } | null {
  if (spec === undefined || spec === "") {
    return null;
  }
  const match = /^([FJS]\d):(\d+)$/.exec(spec);
  if (!match || !(FAULT_POINTS as readonly string[]).includes(match[1]!) || Number(match[2]) < 1) {
    throw new Error(`KAIROS_FAULT must be <point>:<nth> with a section 9 point, got "${spec}"`);
  }
  return { point: match[1] as FaultPoint, nth: Number(match[2]) };
}

/** Arms the fault point named by KAIROS_FAULT in this thread. Called once per thread at open. */
export function armFaults(enabled: boolean, spec: string | undefined = process.env.KAIROS_FAULT): void {
  armed = enabled ? parseFault(spec) : null;
  hits = 0;
}

export function faultPoint(point: FaultPoint): void {
  if (armed === null || armed.point !== point) {
    return;
  }
  hits += 1;
  if (hits === armed.nth) {
    process.kill(process.pid, "SIGKILL");
    // From a worker thread the call returns before the process ends, and the next statement could
    // commit (388 of 400 tries ran on, KAI-240). Nothing after the fault point may run.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
}

/** How many times the armed point was reached in this thread; a driver uses it to calibrate `nth`. */
export function faultHits(): number {
  return hits;
}
