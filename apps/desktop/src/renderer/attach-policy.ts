// What the terminal view does when kairosd refuses its session.attach (M15
// section 5.5). Pure, so it is unit-tested apart from the React view.

/** M15 section 8, "Reconnect backoff": 100 ms doubling to 2 s. */
export const BACKOFF_MIN_MS = 100;
export const BACKOFF_MAX_MS = 2_000;
/** M15 section 5.5: attach attempts in all before the view renders the ended state. */
export const ATTACH_ATTEMPTS = 6;
/** M15 section 9: E_SNAPSHOT_UNFAITHFUL after 3 tries leaves the banner. */
export const SNAPSHOT_TRIES = 3;

export type AttachDecision =
  | { action: "retry"; delayMs: number }
  | { action: "ended" }
  /** M15 section 9: banner with the reason, terminal left blank, header still live. */
  | { action: "banner"; reason: string }
  | { action: "other" };

const backoff = (attemptsMade: number) => Math.min(BACKOFF_MIN_MS * 2 ** (attemptsMade - 1), BACKOFF_MAX_MS);

/**
 * `attemptsMade` counts refused attaches so far (1 after the first refusal).
 * - Right after a Resume, E_STALE_EPOCH (the new epoch is not current yet) and
 *   E_MODEL_UNAVAILABLE (a restarted host's model is starting) are transient.
 * - E_HOST_LOST is retryable (M4; M1 section 8): kairosd's link to the PTY
 *   host can drop briefly. Except when details.host_error is E_AUTH: a token
 *   mismatch never clears on retry, so that is the honest end at once.
 * After ATTACH_ATTEMPTS attempts each of these renders the ended state, so a
 * real host death or an ended runtime stays honest. E_SESSION_UNKNOWN ends at once.
 * E_NOT_READY (kairosd restarted and is still loading) says nothing about the session, so it is
 * retried for as long as kairosd answers it (KAI-240).
 */
export function attachRefusal(code: string, details: Record<string, unknown> | undefined, attemptsMade: number, retryable?: boolean): AttachDecision {
  if (code === "E_SESSION_UNKNOWN") return { action: "ended" };
  if (code === "E_NOT_READY") return { action: "retry", delayMs: backoff(attemptsMade) };
  // M15 section 9: the retried request is the one that failed. A refused attach
  // leaves the connection unattached, so it is retried as session.attach (never
  // terminal.snapshot, which an unattached connection never answers), honoring
  // M3's per-reason retryable flag, up to SNAPSHOT_TRIES, then the banner.
  if (code === "E_SNAPSHOT_UNFAITHFUL") {
    const reason = typeof details?.["reason"] === "string" ? details["reason"] : "unfaithful";
    if (retryable === false || attemptsMade >= SNAPSHOT_TRIES) return { action: "banner", reason };
    return { action: "retry", delayMs: backoff(attemptsMade) };
  }
  if (code === "E_HOST_LOST" && details?.["host_error"] === "E_AUTH") return { action: "ended" };
  if (code === "E_STALE_EPOCH" || code === "E_MODEL_UNAVAILABLE" || code === "E_HOST_LOST") {
    if (attemptsMade >= ATTACH_ATTEMPTS) return { action: "ended" };
    return { action: "retry", delayMs: backoff(attemptsMade) };
  }
  return { action: "other" };
}

/** The view's attach refusals since its last successful attach. */
export class AttachRetries {
  private attempts = 0;
  private waits = 0;
  /** A refused session.attach: what to do next. */
  refused(code: string, details: Record<string, unknown> | undefined, retryable?: boolean): AttachDecision {
    // Waiting for kairosd uses up none of the attempts the session itself gets.
    if (code === "E_NOT_READY") return attachRefusal(code, details, ++this.waits, retryable);
    const decision = attachRefusal(code, details, this.attempts + 1, retryable);
    if (decision.action !== "other") this.attempts += 1;
    return decision;
  }
  /** An attach succeeded: the next refusal starts over. */
  attached(): void { this.attempts = 0; this.waits = 0; }
  get count(): number { return this.attempts; }
}
