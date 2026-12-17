// M8 section 8.3: resolving the effective status from ranked, expiring observations, and driving
// the section 6.2 runtime machine from it. Every function is pure: it takes a tracker and returns
// a new one. The coordinator (outline 1.7) stores what these return; nothing here does I/O.
//
// One reading is load-bearing and is logged in KAI-036's agent log: the view's `state` is always
// the runtime machine's state. Observations propose; the machine decides (rows 6 to 9, 17, 18).
// The view then names the observation that supports that state, so its source and age are true.
import { runtimeTransition, type RuntimeOutcome, type RuntimeSnapshot, type RuntimeState, type RuntimeTrigger } from "../states.js";
import { DEFAULT_STATUS_POLICY, STATUS_SOURCES, expiresAt, type StatusPolicy, type StatusSource, type WaitReason } from "./policy.js";

/** Section 8.1: what every observation records. Times are Unix milliseconds, UTC. */
export interface Observation {
  /** Minted as a UUIDv7 when stored; null while only in memory. */
  observation_id: string | null;
  session_id: string;
  runtime_epoch: number;
  source: StatusSource;
  /** For example `ksp:agent.report`, `codex:hook:Stop`, `codex:rollout`, `pty:exit`, `pty:head_seq`. */
  channel: string;
  observed_at: number;
  received_at: number;
  /** Section 8.2; null means never by time while the process is live. */
  expires_at: number | null;
  /** The runtime state it proposes, or null when it proposes none (rule 6: unmapped provider state). */
  state: RuntimeState | null;
  /** The raw provider value, kept and shown even when unmapped [MP: "never discarded"]. */
  provider_state: string | null;
  /** Rule 8: a hook observation that ends activity (a turn end or a session end) needs corroboration. */
  ends: "turn" | "session" | null;
  /** Rule 5: heuristic observations only annotate activity. */
  activity: "output_recent" | "quiet" | null;
  detail?: Record<string, unknown>;
}

export type ObservationInput = Pick<Observation, "session_id" | "runtime_epoch" | "source" | "channel" | "observed_at"> &
  Partial<Pick<Observation, "observation_id" | "received_at" | "state" | "provider_state" | "ends" | "activity" | "detail">>;

/** Fills defaults and computes `expires_at` from the policy (section 8.2). */
export function makeObservation(input: ObservationInput, policy: StatusPolicy = DEFAULT_STATUS_POLICY): Observation {
  const state = input.state ?? null;
  const obs: Observation = {
    observation_id: input.observation_id ?? null,
    session_id: input.session_id,
    runtime_epoch: input.runtime_epoch,
    source: input.source,
    channel: input.channel,
    observed_at: input.observed_at,
    received_at: input.received_at ?? input.observed_at,
    expires_at: expiresAt(input.source, state, input.channel, input.observed_at, policy),
    state,
    provider_state: input.provider_state ?? null,
    ends: input.ends ?? null,
    activity: input.activity ?? null,
  };
  if (input.detail !== undefined) obs.detail = input.detail;
  return obs;
}

/** Section 8.5, verbatim. Times are ISO 8601 strings. */
export type StatusEnded = null | "exited" | "killed" | "terminated" | "host_drain" | "runtime_lost" | "epoch_mismatch" | "workspace_trashed";
export interface StatusView {
  state: RuntimeState;
  activity: "known" | "unknown" | "output_recent" | "quiet";
  source: StatusSource;
  channel: string;
  since: string;
  confirmed_at: string;
  stale: boolean;
  provider_state: string | null;
  corroboration: "not_required" | "pending" | "corroborated" | "unverified";
  ended: StatusEnded;
  exit_code: number | null;
  completion: { completion_id: string; verified: boolean } | null;
  /** KAI-105: why a `waiting_input` agent waits (Idle or Question); null in every other state. */
  wait_reason: WaitReason | null;
}

/** What last set the state, used when no live observation supports it any more (rule 7). */
export interface Provenance {
  source: StatusSource;
  channel: string;
  at: number;
  provider_state: string | null;
}

export interface StatusTracker {
  session_id: string;
  runtime_epoch: number;
  snapshot: RuntimeSnapshot;
  /** When the current state became effective. */
  since: number;
  origin: Provenance;
  /** Every observation this generation received, in arrival order. */
  observations: readonly Observation[];
  /**
   * The newest `observed_at` of an observation that won the ranking (a transition or a refresh). An
   * older observation never drives a transition later, even after a newer higher-ranked one expires
   * (section 8.3 rule 3, read with "a lower source never overrides an unexpired higher one").
   */
  driven_at: number;
  ended: StatusEnded;
  exit_code: number | null;
  completion: { completion_id: string; verified: boolean } | null;
}

/** What happened to one observation. `transition` changed state; `refresh` re-confirmed it. */
export interface ObservationRecord {
  observation: Observation;
  effect: "transition" | "refresh" | "ignored";
  /** The section 6.2 row, when the machine ran; null when the observation never reached it. */
  row: number | null;
  reason: string;
}

export interface StepResult {
  tracker: StatusTracker;
  outcome: RuntimeOutcome | null;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** Row 1: a session whose launch intent just committed. */
export function startTracker(session_id: string, runtime_epoch: number, at: number): StatusTracker {
  return {
    session_id,
    runtime_epoch,
    snapshot: { state: "created", live: false, terminating: false },
    since: at,
    origin: { source: "process", channel: "kairosd:launch_intent", at, provider_state: null },
    observations: [],
    driven_at: Number.NEGATIVE_INFINITY,
    ended: null,
    exit_code: null,
    completion: null,
  };
}

const unexpired = (obs: Observation, now: number): boolean => obs.observed_at <= now && (obs.expires_at === null || obs.expires_at > now);

/**
 * Rule 3 per source: the newest observation that proposes a state. If that newest one has
 * expired, the source has nothing: an older held observation was superseded by it (section 8.2,
 * "superseded by the next hook"). Disabled (gated) sources never count.
 */
function candidates(t: StatusTracker, now: number, policy: StatusPolicy): Observation[] {
  const newest = new Map<StatusSource, Observation>();
  for (const source of STATUS_SOURCES) {
    if (source === "heuristic" || !policy.sources[source].enabled) continue;
    let found: Observation | null = null;
    for (const obs of t.observations) {
      if (obs.source !== source || obs.state === null || obs.observed_at > now) continue;
      if (found === null || obs.observed_at >= found.observed_at) found = obs;
    }
    if (found !== null) newest.set(source, found);
  }
  // KAI-105 Claude Esc rule: a newer transcript turn end supersedes the hook's differing proposal ("superseded by
  // the next hook", for a provider with no interrupt hook). The hook source then has nothing.
  const hook = newest.get("hook");
  const transcript = newest.get("transcript");
  if (policy.transcriptTurnEndSupersedesHook === true && hook !== undefined && transcript !== undefined
    && transcript.ends === "turn" && transcript.observed_at > hook.observed_at && transcript.state !== hook.state) newest.delete("hook");
  const out = [...newest.values()].filter((obs) => unexpired(obs, now));
  return out.sort((a, b) => policy.sources[b.source].rank - policy.sources[a.source].rank);
}

/** The observation's proposal as a section 6.2 trigger. Observations never propose completion. */
function triggerFor(obs: Observation): RuntimeTrigger | null {
  switch (obs.state) {
    case "waiting_input":
    case "waiting_approval":
    case "blocked":
      return { kind: "status", to: obs.state, source: obs.source };
    case "running":
      return { kind: "activity", source: obs.source };
    case "failed":
      return { kind: "failure_reported", source: obs.source };
    default:
      // completed needs an accepted completion record (section 9); the rest are process states.
      return null;
  }
}

function provenanceOf(obs: Observation): Provenance {
  return { source: obs.source, channel: obs.channel, at: obs.observed_at, provider_state: obs.provider_state };
}

/**
 * Re-resolves at `now`: the highest-ranked unexpired proposal may drive the machine when it
 * differs from the current state and is newer than every observation that drove it before.
 * Expiry itself never invents a state; it only lets an already-observed lower proposal win.
 */
export function advance(t: StatusTracker, now: number, policy: StatusPolicy = DEFAULT_STATUS_POLICY): StepResult {
  if (!t.snapshot.live) return { tracker: t, outcome: null };
  const winner = candidates(t, now, policy)[0];
  if (winner === undefined || winner.observed_at < t.driven_at) return { tracker: t, outcome: null };
  if (winner.state === t.snapshot.state) {
    // A refresh: it re-confirms the state, and an older proposal can no longer win after it expires.
    return { tracker: winner.observed_at > t.driven_at ? { ...t, driven_at: winner.observed_at } : t, outcome: null };
  }
  const trigger = triggerFor(winner);
  if (trigger === null) return { tracker: t, outcome: null };
  const outcome = runtimeTransition(t.snapshot, trigger);
  if (!outcome.applied || outcome.to.state === t.snapshot.state) return { tracker: t, outcome };
  return {
    tracker: { ...t, snapshot: outcome.to, since: Math.max(now, winner.observed_at), origin: provenanceOf(winner), driven_at: winner.observed_at },
    outcome,
  };
}

/**
 * Takes in one observation. Rule 6: an unmapped `provider_state` is mapped through the adapter's
 * `stateMap`; a value still unmapped proposes nothing and stays visible.
 */
export function recordObservation(
  t: StatusTracker,
  input: Observation,
  now: number,
  policy: StatusPolicy = DEFAULT_STATUS_POLICY,
  stateMap: Readonly<Record<string, RuntimeState>> = {},
): StepResult & { record: ObservationRecord } {
  let obs = input;
  if (obs.state === null && obs.provider_state !== null && Object.hasOwn(stateMap, obs.provider_state)) {
    const state = stateMap[obs.provider_state]!;
    obs = { ...obs, state, expires_at: expiresAt(obs.source, state, obs.channel, obs.observed_at, policy) };
  }
  const tracker: StatusTracker = { ...t, observations: [...t.observations, obs] };
  const done = (effect: ObservationRecord["effect"], row: number | null, reason: string, step: StepResult = { tracker, outcome: null }) => ({
    ...step,
    record: { observation: obs, effect, row, reason },
  });

  if (obs.session_id !== t.session_id || obs.runtime_epoch !== t.runtime_epoch) {
    // Section 8.4: another session's or epoch's report is refused before it is recorded.
    return { tracker: t, outcome: null, record: { observation: obs, effect: "ignored", row: null, reason: "names another session or epoch" } };
  }
  if (!policy.sources[obs.source].enabled) {
    return done("ignored", null, `${obs.source} source is gated`);
  }
  if (obs.source === "heuristic") {
    // Row 17: a heuristic observation annotates activity and never changes state.
    const outcome = runtimeTransition(t.snapshot, { kind: "activity", source: "heuristic" });
    return done("ignored", outcome.row, "heuristic observations annotate activity only", { tracker, outcome });
  }
  if (obs.state === null) {
    return done("ignored", 18, obs.provider_state === null ? "proposes no state" : `provider state ${obs.provider_state} is unmapped; state kept, raw value shown`);
  }
  if (!t.snapshot.live) {
    const trigger = triggerFor(obs);
    const outcome = trigger === null ? null : runtimeTransition(t.snapshot, trigger);
    return done("ignored", outcome?.row ?? 18, "the process is not live", { tracker, outcome });
  }
  const winner = candidates(tracker, now, policy)[0];
  const step = advance(tracker, now, policy);
  if (step.tracker.snapshot.state !== t.snapshot.state) {
    if (winner === obs) return done("transition", step.outcome?.row ?? null, `${t.snapshot.state} to ${step.tracker.snapshot.state}`, step);
    // The re-resolve moved state on another observation's account (a lower one after an expiry).
    return done("ignored", 18, "another observation won", step);
  }
  if (winner !== undefined && winner !== obs) return done("ignored", 18, `outranked by ${winner.source}`, step);
  if (winner === obs && obs.state === t.snapshot.state) return done("refresh", null, "re-confirms the current state", step);
  if (winner === undefined) return done("ignored", 18, "expired on arrival", step);
  if (obs.observed_at < t.driven_at) return done("ignored", 18, "older than the observation that set the state", step);
  if (triggerFor(obs) === null) return done("ignored", 18, `observations never propose ${obs.state}`, step);
  return done("ignored", step.outcome?.row ?? 18, "the runtime machine refused it", step);
}

/** How a process fact ends up in `StatusView.ended`. `launch_failed` has no view value (section 8.5). */
function endedFor(outcome: RuntimeOutcome): StatusEnded | undefined {
  if (outcome.exit !== null) return outcome.exit;
  if (outcome.ended === "runtime_lost" || outcome.ended === "epoch_mismatch") return outcome.ended;
  return undefined;
}

/**
 * Process and coordinator facts (rows 2 to 5, 10 to 16): spawn, host running, exit, host lost,
 * terminate. These always reach the machine; a process end is the one lower-source fact that
 * overrides every higher one, because it expires every live observation at once (section 8.2).
 */
export function applyProcessTrigger(
  t: StatusTracker,
  trigger: RuntimeTrigger,
  at: number,
  info: { channel: string; exit_code?: number | null },
): StepResult {
  const outcome = runtimeTransition(t.snapshot, trigger);
  if (!outcome.applied) return { tracker: t, outcome };
  const ended = endedFor(outcome);
  const changed = outcome.to.state !== t.snapshot.state;
  const next: StatusTracker = {
    ...t,
    snapshot: outcome.to,
    since: changed ? at : t.since,
    origin: changed || !outcome.to.live ? { source: "process", channel: info.channel, at, provider_state: null } : t.origin,
    ...(ended !== undefined ? { ended } : {}),
    ...(outcome.exit !== null ? { exit_code: info.exit_code ?? null } : {}),
  };
  if (trigger.kind === "host_running") {
    next.observations = [...t.observations, makeObservation({ session_id: t.session_id, runtime_epoch: t.runtime_epoch, source: "process", channel: info.channel, observed_at: at, state: "running" })];
  }
  return { tracker: next, outcome };
}

/** Section 9 acceptance, after `evaluateCompletion`: only a verified record moves state (row 8). */
export function applyCompletion(t: StatusTracker, completion: { completion_id: string; verified: boolean }, at: number): StepResult {
  if (!completion.verified) {
    // Stored and labeled "claimed, not verified"; runtime state unchanged.
    return { tracker: { ...t, completion }, outcome: null };
  }
  const outcome = runtimeTransition(t.snapshot, { kind: "completion_accepted" });
  if (!outcome.applied) return { tracker: t, outcome };
  return {
    // driven_at moves to the acceptance, so only activity observed after it can leave completed (row 7).
    tracker: { ...t, snapshot: outcome.to, since: at, origin: { source: "hook", channel: "ksp:agent.report", at, provider_state: null }, completion, driven_at: Math.max(t.driven_at, at) },
    outcome,
  };
}

/**
 * Rule 8. Corroboration changes how the status renders, never which state wins. The process
 * source corroborates by ending: a process end makes the session not live, and rule 2 then
 * renders the machine's state with no hook claim left to corroborate.
 */
function corroboration(t: StatusTracker, support: Observation, now: number, policy: StatusPolicy): StatusView["corroboration"] {
  if (support.source !== "hook" || support.ends === null) return "not_required";
  const window = policy.sources.hook.expiry_seconds * 1000;
  const matched = t.observations.some(
    (obs) =>
      obs !== support &&
      obs.observed_at <= now &&
      Math.abs(obs.observed_at - support.observed_at) <= window &&
      obs.source === "transcript" &&
      policy.sources.transcript.enabled &&
      obs.state === support.state,
  );
  if (matched) return "corroborated";
  return now < support.observed_at + window ? "pending" : "unverified";
}

/**
 * KAI-105: one observation's wait reason. An `attention.set` raise carries its reason in `detail`
 * (M20 section 4, reason `question`); every other observation maps its raw `provider_state` through
 * the adapter's map in the policy.
 */
export function observationWaitReason(obs: Observation, policy: StatusPolicy = DEFAULT_STATUS_POLICY): WaitReason | null {
  if (obs.channel === "ksp:attention.set") return obs.detail?.["reason"] === "question" ? "question" : null;
  const map = policy.waitReasons;
  return obs.provider_state !== null && map !== undefined && Object.hasOwn(map, obs.provider_state) ? map[obs.provider_state]! : null;
}

/**
 * KAI-105, M8 section 8.5: why the agent waits, for `waiting_input` only. The wait is the stretch of
 * `waiting_input` proposals since the newest hook or transcript proposal of any other state. It is a
 * `question` when a question signal in that stretch is newer than every turn end that really ended
 * the turn (`ends: "turn"`); otherwise `turn_end`. A reminder such as Claude's idle_prompt
 * notification maps to `turn_end` but ends nothing, so it never relabels an open question. A question
 * asked in plain text at the end of a turn has no distinct signal and reads `turn_end`.
 */
function waitReasonAt(t: StatusTracker, now: number, policy: StatusPolicy): WaitReason | null {
  if (t.snapshot.state !== "waiting_input") return null;
  // An attention.set raise moves state itself (M20 section 4), outside the ranking, so it counts even
  // where the hook source is gated (generic agents).
  const counts = (obs: Observation) => obs.state !== null && obs.observed_at <= now
    && (obs.channel === "ksp:attention.set" || ((obs.source === "hook" || obs.source === "transcript") && policy.sources[obs.source].enabled));
  let from = Number.NEGATIVE_INFINITY;
  for (const obs of t.observations) if (counts(obs) && obs.state !== "waiting_input") from = Math.max(from, obs.observed_at);
  let question = Number.NEGATIVE_INFINITY;
  let ended = Number.NEGATIVE_INFINITY;
  for (const obs of t.observations) {
    if (!counts(obs) || obs.state !== "waiting_input" || obs.observed_at < from) continue;
    const reason = observationWaitReason(obs, policy);
    if (reason === "question") question = Math.max(question, obs.observed_at);
    else if (reason === "turn_end" && obs.ends === "turn") ended = Math.max(ended, obs.observed_at);
  }
  return question > ended ? "question" : "turn_end";
}

/** Section 8.5: the view every surface renders at `now`. Call `advance` first to apply expiries. */
export function viewAt(t: StatusTracker, now: number, policy: StatusPolicy = DEFAULT_STATUS_POLICY): StatusView {
  const base = { state: t.snapshot.state, since: iso(t.since), ended: t.ended, exit_code: t.exit_code, completion: t.completion, wait_reason: waitReasonAt(t, now, policy) };
  if (!t.snapshot.live) {
    // Rule 2: no live process, so the machine's state stands and no observation is live.
    return { ...base, activity: "unknown", source: t.origin.source, channel: t.origin.channel, confirmed_at: iso(t.origin.at), stale: false, provider_state: t.origin.provider_state, corroboration: "not_required" };
  }
  const cands = candidates(t, now, policy);
  const support = cands.find((obs) => obs.state === t.snapshot.state && obs.source !== "process") ?? null;
  const rawFrom = t.observations
    .filter((obs) => (obs.source === "hook" || obs.source === "transcript") && policy.sources[obs.source].enabled && obs.provider_state !== null && unexpired(obs, now))
    .reduce<Observation | null>((best, obs) => (best === null || obs.observed_at >= best.observed_at ? obs : best), null);
  const provider_state = rawFrom?.provider_state ?? support?.provider_state ?? null;

  if (support !== null) {
    return { ...base, activity: "known", source: support.source, channel: support.channel, confirmed_at: iso(support.observed_at), stale: false, provider_state, corroboration: corroboration(t, support, now, policy) };
  }
  const proc = cands.find((obs) => obs.source === "process") ?? null;
  if (t.snapshot.state === "running" && proc !== null) {
    // Rules 4 and 5: a live process alone shows running, activity unknown, or a heuristic annotation.
    const heuristic = policy.sources.heuristic.enabled
      ? t.observations.filter((obs) => obs.source === "heuristic" && obs.activity !== null && unexpired(obs, now)).reduce<Observation | null>((best, obs) => (best === null || obs.observed_at >= best.observed_at ? obs : best), null)
      : null;
    return { ...base, activity: heuristic?.activity ?? "unknown", source: "process", channel: proc.channel, confirmed_at: iso(proc.observed_at), stale: false, provider_state, corroboration: "not_required" };
  }
  if ((t.snapshot.state === "completed" || t.snapshot.state === "failed") && t.origin.channel === "ksp:agent.report") {
    // An accepted completion holds until the next activity; it does not expire.
    return { ...base, activity: "known", source: t.origin.source, channel: t.origin.channel, confirmed_at: iso(t.origin.at), stale: false, provider_state, corroboration: "not_required" };
  }
  // Rule 7: nothing live supports the state, so show the last one, marked stale.
  return { ...base, activity: "unknown", source: t.origin.source, channel: t.origin.channel, confirmed_at: iso(t.origin.at), stale: true, provider_state, corroboration: "not_required" };
}

/** `advance` then `viewAt`: the effective status at `now`. */
export function statusAt(t: StatusTracker, now: number, policy: StatusPolicy = DEFAULT_STATUS_POLICY): { tracker: StatusTracker; view: StatusView; outcome: RuntimeOutcome | null } {
  const step = advance(t, now, policy);
  return { tracker: step.tracker, view: viewAt(step.tracker, now, policy), outcome: step.outcome };
}
