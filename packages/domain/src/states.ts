// M8 sections 5 and 6: the task, agent, and session runtime state machines, in one place.
// Every function here is pure. Handlers call them and write what they return, so a later
// status-marker experiment (AP-D5-6) can swap this file without touching storage code.
// the maintainer's 2026-11-15 answers are the baseline arm: P-2 (closed statuses), P-4 (sleeping),
// Q1 (signal death raises no attention), Q2 (every turn end is waiting_input).

// ---------------------------------------------------------------- task status (section 5.1)

export const TASK_STATUSES = ["backlog", "in-progress", "qa", "resolved", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const OPEN_TASK_STATUSES: readonly TaskStatus[] = ["backlog", "in-progress", "qa"];
export const CLOSED_TASK_STATUSES: readonly TaskStatus[] = ["resolved", "cancelled"];

export const isTaskStatus = (value: unknown): value is TaskStatus => (TASK_STATUSES as readonly unknown[]).includes(value);
export const isOpenTaskStatus = (value: TaskStatus): boolean => OPEN_TASK_STATUSES.includes(value);

export type TaskTrigger =
  | { kind: "create" }
  | { kind: "stage"; mapped: TaskStatus }
  | { kind: "update"; to: TaskStatus; by: "user" | "agent" };

export type TaskOutcome =
  | { ok: true; to: TaskStatus; changed: boolean }
  | { ok: false; code: "E_TASK_CLOSED" | "E_INVALID_ARGUMENT"; reason: string };

export function taskTransition(from: TaskStatus | null, trigger: TaskTrigger): TaskOutcome {
  if (from === null) {
    return trigger.kind === "create"
      ? { ok: true, to: "backlog", changed: true }
      : { ok: false, code: "E_INVALID_ARGUMENT", reason: "the task does not exist" };
  }
  if (trigger.kind === "create") {
    return { ok: false, code: "E_INVALID_ARGUMENT", reason: "the task already exists" };
  }
  const open = isOpenTaskStatus(from);
  if (trigger.kind === "stage") {
    if (!open) {
      // The stage report is recorded; only the status change is refused.
      return { ok: false, code: "E_TASK_CLOSED", reason: `the task is ${from}` };
    }
    if (!isOpenTaskStatus(trigger.mapped)) {
      return { ok: false, code: "E_INVALID_ARGUMENT", reason: "a stage maps only to an open status" };
    }
    return { ok: true, to: trigger.mapped, changed: trigger.mapped !== from };
  }
  if (open) {
    // Any open status to any status: open to open, or a close to resolved or cancelled.
    return { ok: true, to: trigger.to, changed: trigger.to !== from };
  }
  // Closed. Asking for the status it already has changes nothing, so it is no refusal (KAI-091
  // review: resolved to resolved beside another field). Only the user reopens; a move to the
  // other closed status is not in the table, so it is refused.
  if (trigger.to === from) {
    return { ok: true, to: from, changed: false };
  }
  if (isOpenTaskStatus(trigger.to) && trigger.by === "user") {
    return { ok: true, to: trigger.to, changed: true };
  }
  return { ok: false, code: "E_TASK_CLOSED", reason: `the task is ${from}` };
}

// ---------------------------------------------------------------- agent stage (section 5.2)

/** The master plan's nine stages, verbatim and in order. */
export const STAGES = [
  "backlog",
  "idea",
  "planning",
  "implementation",
  "testing",
  "refinement",
  "deployment",
  "qa",
  "deployed-verification",
] as const;
export type Stage = (typeof STAGES)[number];
export const isStage = (value: unknown): value is Stage => (STAGES as readonly unknown[]).includes(value);

/** Stage to task status [MP]. */
export function stageToStatus(stage: Stage): TaskStatus {
  if (stage === "backlog") return "backlog";
  if (stage === "qa" || stage === "deployed-verification") return "qa";
  return "in-progress";
}

/** What the containment rule (section 9) concluded about a stage report's artifact. */
export type StageEvidence = "resolved" | "absent" | "missing" | "escapes" | "symlink" | "not_regular";

export type StageTrigger = { kind: "create" } | { kind: "stage"; stage: Stage; evidence: StageEvidence };

export type StageOutcome = { ok: true; to: Stage } | { ok: false; code: "E_STAGE_EVIDENCE" | "E_INVALID_ARGUMENT"; reason: string };

export function stageTransition(from: Stage | null, trigger: StageTrigger): StageOutcome {
  if (from === null) {
    return trigger.kind === "create" ? { ok: true, to: "backlog" } : { ok: false, code: "E_INVALID_ARGUMENT", reason: "the agent does not exist" };
  }
  if (trigger.kind === "create") {
    return { ok: false, code: "E_INVALID_ARGUMENT", reason: "the agent already exists" };
  }
  // Any stage may follow any other; the artifact alone decides.
  if (trigger.evidence !== "resolved") {
    return { ok: false, code: "E_STAGE_EVIDENCE", reason: `stage artifact ${trigger.evidence}` };
  }
  return { ok: true, to: trigger.stage };
}

// ---------------------------------------------------------------- session runtime (section 6)

export const RUNTIME_STATES = [
  "created",
  "starting",
  "running",
  "waiting_input",
  "waiting_approval",
  "blocked",
  "completed",
  "failed",
  "cancelled",
  "sleeping",
] as const;
export type RuntimeState = (typeof RUNTIME_STATES)[number];
export const isRuntimeState = (value: unknown): value is RuntimeState => (RUNTIME_STATES as readonly unknown[]).includes(value);

/** Why a generation ended without an exit record. Exits are recorded in `exit_json` instead. */
export const ENDED_REASONS = ["launch_failed", "runtime_lost", "epoch_mismatch"] as const;
export type EndedReason = (typeof ENDED_REASONS)[number];

/**
 * A session's machine state. `live` means the host reports the process running; it is derived
 * from the row (see `isLive`), never stored. `terminating` is the stored session.terminate intent.
 */
export interface RuntimeSnapshot {
  state: RuntimeState;
  live: boolean;
  terminating: boolean;
}

export type SignalSource = "hook" | "transcript" | "process" | "heuristic";
export type ExitReason = "terminated" | "killed" | "exited" | "host_drain";

export type RuntimeTrigger =
  | { kind: "launch_intent" }
  | { kind: "spawn_sent" }
  | { kind: "launch_refused" }
  /** `resumed`: the generation came from row 16 (session.resume, which sends no prompt). */
  | { kind: "host_running"; resumed?: boolean }
  /** `resumed`: as on host_running, the generation continues a recorded conversation. */
  | { kind: "host_failed"; resumed?: boolean }
  | { kind: "spawn_timeout"; resumed?: boolean }
  | { kind: "status"; to: "waiting_input" | "waiting_approval" | "blocked"; source: SignalSource }
  | { kind: "activity"; source: SignalSource }
  | { kind: "completion_accepted" }
  | { kind: "failure_reported"; source: SignalSource | "agent" }
  | { kind: "terminate_requested" }
  | { kind: "exit"; reason: ExitReason }
  | { kind: "host_lost" }
  | { kind: "epoch_mismatch" }
  | { kind: "resume_accepted" };

export type RuntimeTriggerKind = RuntimeTrigger["kind"];

export interface RuntimeOutcome {
  /** The section 6.2 row that decided the outcome (1 to 18). */
  row: number;
  /** False for rows 17 and 18: nothing changes, and an observation is recorded with applied: false. */
  applied: boolean;
  to: RuntimeSnapshot;
  /** Set when the generation ends without an exit record. */
  ended: EndedReason | null;
  /** The exit reason to record in exit_json, when the trigger was an exit. */
  exit: ExitReason | null;
  /** A runtime_fault attention to raise (M20); null raises none. */
  attention: "launch_failed" | "runtime_lost" | "epoch_mismatch" | null;
  /** runtime.started (a generation's spawn) or runtime.ended. */
  generation: "started" | "ended" | null;
  /** Row 16: mint a new runtime_id at epoch + 1. */
  newGeneration: boolean;
}

/** States that exist only while a process is live. */
const ACTIVE: readonly RuntimeState[] = ["running", "waiting_input", "waiting_approval", "blocked"];
const WAITING: readonly RuntimeState[] = ["waiting_input", "waiting_approval", "blocked"];

/** The snapshots a session can be in. `terminating` is meaningful only while live. */
export function reachableSnapshots(): RuntimeSnapshot[] {
  const out: RuntimeSnapshot[] = [];
  for (const state of RUNTIME_STATES) {
    const lives = ACTIVE.includes(state) ? [true] : state === "completed" || state === "failed" ? [true, false] : [false];
    for (const live of lives) {
      for (const terminating of live ? [false, true] : [false]) {
        out.push({ state, live, terminating });
      }
    }
  }
  return out;
}

/** Every trigger variant the machine distinguishes, for the totality test. */
export function triggerVariants(): RuntimeTrigger[] {
  const sources: SignalSource[] = ["hook", "transcript", "process", "heuristic"];
  return [
    { kind: "launch_intent" },
    { kind: "spawn_sent" },
    { kind: "launch_refused" },
    { kind: "host_running" },
    { kind: "host_running", resumed: true },
    { kind: "host_failed" },
    { kind: "host_failed", resumed: true },
    { kind: "spawn_timeout" },
    { kind: "spawn_timeout", resumed: true },
    ...(["waiting_input", "waiting_approval", "blocked"] as const).flatMap((to) => sources.map((source) => ({ kind: "status" as const, to, source }))),
    ...sources.map((source) => ({ kind: "activity" as const, source })),
    { kind: "completion_accepted" },
    ...[...sources, "agent" as const].map((source) => ({ kind: "failure_reported" as const, source })),
    { kind: "terminate_requested" },
    ...(["terminated", "killed", "exited", "host_drain"] as const).map((reason) => ({ kind: "exit" as const, reason })),
    { kind: "host_lost" },
    { kind: "epoch_mismatch" },
    { kind: "resume_accepted" },
  ];
}

function outcome(row: number, to: RuntimeSnapshot, extra: Partial<Omit<RuntimeOutcome, "row" | "to" | "applied">> = {}): RuntimeOutcome {
  return { row, applied: true, to, ended: null, exit: null, attention: null, generation: null, newGeneration: false, ...extra };
}

const unchanged = (row: 17 | 18, from: RuntimeSnapshot): RuntimeOutcome => ({ ...outcome(row, from), applied: false });

const ended = (state: RuntimeState): RuntimeSnapshot => ({ state, live: false, terminating: false });

/**
 * Section 6.2. `from` is null before row 1. The table is total: every (snapshot, trigger) pair
 * lands on a row, and row 18 catches every pair the table does not list.
 */
export function runtimeTransition(from: RuntimeSnapshot | null, trigger: RuntimeTrigger): RuntimeOutcome {
  if (from === null) {
    if (trigger.kind === "launch_intent") {
      return outcome(1, { state: "created", live: false, terminating: false });
    }
    // No session: nothing to change. Callers refuse before reaching here.
    return { ...outcome(18, { state: "created", live: false, terminating: false }), applied: false };
  }
  const { state, live } = from;
  const heuristic = "source" in trigger && trigger.source === "heuristic";

  switch (trigger.kind) {
    case "spawn_sent":
      if (state === "created") return outcome(2, { state: "starting", live: false, terminating: false }, { generation: "started" });
      break;
    case "launch_refused":
      if (state === "created") return outcome(3, ended("failed"), { ended: "launch_failed", attention: "launch_failed", generation: "ended" });
      break;
    case "host_running":
      // KAI-159: a resumed generation gets no prompt, so its agent starts at its prompt. Codex fires no
      // hook and Kimi writes no wire record while idle, so nothing else would ever say so; until then
      // kairos agent message and the D5 note refused it as not ready for input.
      if (state === "starting") return outcome(4, { state: trigger.resumed === true ? "waiting_input" : "running", live: true, terminating: false });
      break;
    case "host_failed":
    case "spawn_timeout":
      // KAI-233 (the maintainer, 2026-12-16): `failed` means the agent never started. A resume that could not
      // start leaves the conversation as it was, so the session sleeps and Play can try again.
      if (state === "starting" && trigger.resumed === true) return outcome(5, ended("sleeping"), { generation: "ended" });
      if (state === "starting") return outcome(5, ended("failed"), { ended: "launch_failed", attention: "launch_failed", generation: "ended" });
      break;
    case "status":
      if (heuristic) return unchanged(17, from);
      // Rows 6 and 7 never fire from the process source.
      if (trigger.source === "process") break;
      if (state === "running" || WAITING.includes(state) || (state === "completed" && live)) {
        return outcome(6, { ...from, state: trigger.to });
      }
      break;
    case "activity":
      if (heuristic) return unchanged(17, from);
      if (trigger.source === "process") break;
      if (WAITING.includes(state) || ((state === "completed" || state === "failed") && live)) {
        return outcome(7, { ...from, state: "running" });
      }
      break;
    case "completion_accepted":
      if (state === "running" || WAITING.includes(state)) return outcome(8, { ...from, state: "completed" });
      break;
    case "failure_reported":
      if (heuristic) return unchanged(17, from);
      // Row 9's sources are a hook or an agent.report.
      if (trigger.source !== "hook" && trigger.source !== "agent") break;
      if (state === "running" || WAITING.includes(state)) return outcome(9, { ...from, state: "failed" });
      break;
    case "terminate_requested":
      // Row 10, first half: the intent is stored; the state changes when the exit arrives.
      if (live) return outcome(10, { ...from, terminating: true });
      break;
    case "exit": {
      if (!live) break;
      // Row 13 before row 10: an accepted completion or a reported failure keeps its outcome.
      // Section 6.2 lists both for a live completed session; see evidence/amendment-proposals.md.
      if (state === "completed" || state === "failed") {
        return outcome(13, ended(state), { exit: trigger.reason, generation: "ended" });
      }
      if (trigger.reason === "terminated") return outcome(10, ended("cancelled"), { exit: "terminated", generation: "ended" });
      // Q1 A: a signal death raises no attention.
      if (trigger.reason === "killed") return outcome(11, ended("failed"), { exit: "killed", generation: "ended" });
      // P-4: a process that exits on its own sleeps, whatever its exit code.
      return outcome(12, ended("sleeping"), { exit: trigger.reason, generation: "ended" });
    }
    case "host_lost":
      if (live) return outcome(14, ended("sleeping"), { ended: "runtime_lost", attention: "runtime_lost", generation: "ended" });
      break;
    case "epoch_mismatch":
      if (live) return outcome(15, ended("sleeping"), { ended: "epoch_mismatch", attention: "epoch_mismatch", generation: "ended" });
      break;
    case "resume_accepted":
      if (!live && (state === "sleeping" || state === "failed" || state === "cancelled" || state === "completed")) {
        return outcome(16, { state: "starting", live: false, terminating: false }, { generation: "started", newGeneration: true });
      }
      break;
    case "launch_intent":
      break;
  }
  return unchanged(18, from);
}

/** Liveness from a sessions row: no end recorded, and past the spawn. */
export function isLive(row: { state: string; ended: string | null; exit_json: string | null }): boolean {
  return row.ended === null && row.exit_json === null && row.state !== "created" && row.state !== "starting" && row.state !== "cancelled" && row.state !== "sleeping";
}

export function snapshotOf(row: { state: string; ended: string | null; exit_json: string | null; terminating: number }): RuntimeSnapshot {
  if (!isRuntimeState(row.state)) {
    throw new Error(`sessions.state ${row.state} is not an M8 runtime state`);
  }
  const live = isLive(row);
  return { state: row.state, live, terminating: live && row.terminating === 1 };
}

/** Section 6.2 rows 3, 5, and 6.3: states from which session.resume may start a generation. */
export const RESUMABLE: readonly RuntimeState[] = ["sleeping", "failed", "cancelled", "completed"];

// ---------------------------------------------------------------- M1's KSP view (section 6.2 mapping)

export type KspSessionState = "starting" | "running" | "terminating" | "exited" | "failed" | "orphaned";

/**
 * Derives M1's `SessionView.state`; it is never stored. `hostLive` is whether the host currently
 * reports the process running. A `created` session is a launch still provisioning, shown as starting.
 */
export function kspSessionState(
  row: { state: string; ended: string | null; exit_json: string | null; terminating: number },
  hostLive: boolean,
): KspSessionState {
  if (row.state === "created" || row.state === "starting") return "starting";
  if (row.ended === "runtime_lost" || row.ended === "epoch_mismatch") return "orphaned";
  if (row.ended === "launch_failed") return "failed";
  if (hostLive && isLive(row)) return row.terminating === 1 ? "terminating" : "running";
  return "exited";
}
