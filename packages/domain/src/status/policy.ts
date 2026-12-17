// M8 sections 8.1 and 8.2: the four status sources, their ranks, and their expiries.
// This is the baseline arm the maintainer approved on 2026-11-15 (E2 B, A1 conditional, Q2 A). Ranking,
// expiry, and the state logic that reads them live only under status/, so a later status-marker
// experiment (KAI-028, AP-D5-6) can swap this folder without touching adapters or storage.
import type { RuntimeState } from "../states.js";

/** Section 8.1, highest rank first: hook > transcript > process > heuristic [MP]. */
export const STATUS_SOURCES = ["hook", "transcript", "process", "heuristic"] as const;
export type StatusSource = (typeof STATUS_SOURCES)[number];
export const isStatusSource = (value: unknown): value is StatusSource => (STATUS_SOURCES as readonly unknown[]).includes(value);

export interface SourcePolicy {
  /** A higher number outranks a lower one. */
  rank: number;
  /**
   * False keeps the source's observations on record but never lets them rank or change state.
   * This is how Codex `hooks.kairos_policy = "gated"` reaches the status engine (M8-C14).
   */
  enabled: boolean;
  /**
   * Section 8.2, in seconds. For hook and transcript, the expiry of an activity (`running`)
   * observation; waiting and blocked observations never expire by time while the process lives.
   * For process, the grace after the host link leaves `attached` (M1's reconnect window).
   * For heuristic, the life of an activity annotation.
   */
  expiry_seconds: number;
}

/**
 * KAI-105 (the maintainer 2026-11-30): why a `waiting_input` agent waits. `turn_end`: its turn ended and it
 * is ready for the next prompt (rendered Idle). `question`: it asked the user something (rendered
 * Question). A label on the view only; it never changes state, ranking, expiry, or attention.
 */
export const WAIT_REASONS = ["turn_end", "question"] as const;
export type WaitReason = (typeof WAIT_REASONS)[number];

export interface StatusPolicy {
  sources: Record<StatusSource, SourcePolicy>;
  /**
   * KAI-105: the provider adapter's map from a raw `provider_state` to its wait reason (M8 section
   * 8.5). Read only when the view's state is `waiting_input`; unmapped values carry no reason.
   */
  waitReasons?: Readonly<Record<string, WaitReason>>;
  /**
   * KAI-105 Claude Esc rule (M8 section 8.2): for a provider whose hooks report no interrupt (Claude Code),
   * a transcript turn end newer than the hook source's newest proposal, and proposing a different
   * state, supersedes that proposal, as a turn-end hook would. Ranking order is unchanged.
   */
  transcriptTurnEndSupersedesHook?: boolean;
}

/** Section 8.2 defaults, `[Proposed]`. A manifest entry's `expiry_seconds` overrides them (section 7.3 rule 4). */
export const DEFAULT_EXPIRY_SECONDS: Readonly<Record<StatusSource, number>> = { hook: 120, transcript: 300, process: 5, heuristic: 120 };

export const DEFAULT_STATUS_POLICY: StatusPolicy = Object.freeze({
  sources: Object.freeze({
    hook: Object.freeze({ rank: 4, enabled: true, expiry_seconds: DEFAULT_EXPIRY_SECONDS.hook }),
    transcript: Object.freeze({ rank: 3, enabled: true, expiry_seconds: DEFAULT_EXPIRY_SECONDS.transcript }),
    process: Object.freeze({ rank: 2, enabled: true, expiry_seconds: DEFAULT_EXPIRY_SECONDS.process }),
    heuristic: Object.freeze({ rank: 1, enabled: true, expiry_seconds: DEFAULT_EXPIRY_SECONDS.heuristic }),
  }),
}) as StatusPolicy;

export type PolicyOverrides = Partial<Record<StatusSource, Partial<SourcePolicy>>>;

/** The default policy with per-source overrides, as an adapter derives one from its manifest entry. */
export function statusPolicy(overrides: PolicyOverrides = {}): StatusPolicy {
  const sources = {} as Record<StatusSource, SourcePolicy>;
  for (const source of STATUS_SOURCES) {
    const merged = { ...DEFAULT_STATUS_POLICY.sources[source], ...overrides[source] };
    if (!Number.isFinite(merged.expiry_seconds) || merged.expiry_seconds <= 0) {
      throw new Error(`${source} expiry_seconds must be a positive number, got ${merged.expiry_seconds}`);
    }
    if (!Number.isFinite(merged.rank)) {
      throw new Error(`${source} rank must be a number, got ${merged.rank}`);
    }
    sources[source] = merged;
  }
  return { sources };
}

/** States a hook or transcript may hold until superseded: never expired by time while the process lives. */
export const HELD_STATES: readonly RuntimeState[] = ["waiting_input", "waiting_approval", "blocked", "failed"];

/** The host-link channel that starts the process source's grace period (section 8.2 row 5). */
export const PROCESS_DETACHED_CHANNEL = "host:detached";

/**
 * Section 8.2. Returns the Unix-millisecond expiry, or null for "never by time while the process
 * is live". Process end expires everything at once; the resolver applies that, not this table.
 */
export function expiresAt(source: StatusSource, state: RuntimeState | null, channel: string, observedAt: number, policy: StatusPolicy): number | null {
  const seconds = policy.sources[source].expiry_seconds;
  switch (source) {
    case "hook":
    case "transcript":
      return state !== null && HELD_STATES.includes(state) ? null : observedAt + seconds * 1000;
    case "process":
      return channel === PROCESS_DETACHED_CHANNEL ? observedAt + seconds * 1000 : null;
    case "heuristic":
      return observedAt + seconds * 1000;
  }
}
