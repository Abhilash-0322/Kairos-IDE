// Reconnect pacing (strategy 4.3 item 4): 1, 2, 5, 10, then every 30 s.
// Each retry costs the gateway a challenge, a signature check, and a ticket,
// and a sleeping Mac answers none of them, so the schedule backs off fast
// and stays at 30 s. A user action (opening the app, the network coming
// back) skips the wait; see RemoteControl.retryNow.

export const BACKOFF_MS: readonly number[] = Object.freeze([1_000, 2_000, 5_000, 10_000, 30_000]);

/** Delay before retry number `attempt` (0-based). */
export function backoffDelay(attempt: number): number {
  return BACKOFF_MS[Math.min(Math.max(0, attempt), BACKOFF_MS.length - 1)]!;
}

/**
 * The banner switches from "Reconnecting…" to "Your Mac is unreachable" once
 * the schedule reaches its 30 s step: by then 18 s of retries have failed,
 * past a Wi-Fi handoff and into "asleep or off Tailscale".
 */
export function isUnreachable(attempt: number): boolean {
  return attempt >= BACKOFF_MS.length - 1;
}

export type Timers = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
};

export const realTimers: Timers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};
