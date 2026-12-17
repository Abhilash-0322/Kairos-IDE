// KAI-166: the PTY host's session slots, as launches and the queue see them.
//
// kairos-pty runs at most `max_sessions` generations at once (M2 section 4.4: 64, counting
// spawning to exiting). On 2026-12-07 the host sat at 64 of 64 and KAI-163's launch failed only
// after kairosd had written its agent, workspace and session and created a worktree. A launch now
// asks the host first and is refused, with nothing written, while every slot is taken.
import type { HostSummary } from "../state.js";

/**
 * kairos-pty's live-session cap (services/kairos-pty/rust/src/limits.rs MAX_SESSIONS), used when
 * the host's welcome does not state `limits.max_sessions`.
 */
export const HOST_MAX_SESSIONS = 64;

/** Host session states that hold a slot (M2: spawning to exiting). */
const OCCUPYING: ReadonlySet<string> = new Set(["spawning", "running", "terminating", "exiting"]);

export interface SessionSlots {
  used: number;
  max: number;
}

/** Slots in use according to the host's own session.list. */
export function usedSlots(reports: readonly Pick<HostSummary, "state">[]): number {
  return reports.filter((row) => OCCUPYING.has(row.state)).length;
}

/** The host's stated cap from its welcome (`limits.max_sessions`), else HOST_MAX_SESSIONS. */
export function maxSessionsFrom(welcome: Record<string, unknown> | null | undefined): number {
  const value = (welcome?.["limits"] as Record<string, unknown> | undefined)?.["max_sessions"];
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : HOST_MAX_SESSIONS;
}

/** The refusal text for a launch while the host is full. */
export function hostFullMessage(slots: SessionSlots): string {
  return `The terminal host is full: ${slots.used} of ${slots.max} agent sessions are running, so nothing was started. End agents you no longer need, then launch again.`;
}

/** The remediation when the host itself refused a spawn at its cap (the slot went between the check and the spawn). */
export const HOST_FULL_REMEDIATION = "The terminal host was full (every agent session slot was taken), so the agent never started. End agents you no longer need, then relaunch this agent.";
