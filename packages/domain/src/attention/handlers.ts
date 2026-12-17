// M20 section 4 and M8 section 9: the storage handlers that write attention. Each runs as one
// P3 transaction inside the storage writer; the worker adds the receipt for a command.
//   attention.raise        attention.set op raise   (Mutation; kairosd checks role hook and the runtime binding)
//   attention.acknowledge  attention.set op acknowledge (Mutation; roles desktop and cli only)
//   attention.raise_fault  a supervision fault (coordinator-internal, `apply`)
//   attention.resolve_fault a supervision fault's condition ended (coordinator-internal, `apply`)
//   agent.report_completion agent.report kind completion (Mutation)
//   attention.notify       KAI-156 `kairos notify` (Mutation; roles desktop, cli, and hook with a report token)
import { refuse } from "../errors.js";
import { isAbsolutePath, isId } from "../ids.js";
import { getSession, transitionSession, type SessionRow } from "../identity.js";
import { snapshotOf, type RuntimeTrigger } from "../states.js";
import { makeObservation } from "../status/resolve.js";
import { observationRow } from "../status/row.js";
import { MAX_VALIDATION_ARTIFACTS } from "../status/completion.js";
import { NOTICE_AUTO_CLEAR_DEFAULT_MINUTES, NOTICE_AUTO_CLEAR_MAX_MINUTES } from "../notifications.js";
import type { DomainTx } from "../tx.js";
import {
  FAULT_SCOPES,
  NOTICE_BODY_MAX,
  NOTICE_FILE_MAX_BYTES,
  NOTICE_FILE_NAME_MAX,
  NOTICE_REASON,
  NOTICE_TITLE_MAX,
  STATEFUL_REASONS,
  type AttentionNotice,
  type AttentionNoticeFile,
  type AttentionRow,
  dedupeKey,
  isFaultReason,
  isRaiseReason,
  normalizeSummary,
  type FaultReason,
  type RaiseReason,
} from "./record.js";
import { acknowledgeAttention, getAttention, raiseAttention, raiseUnapplied, resolveAttention, resolveKey, type RaiseOutcome } from "./store.js";

type Args = Record<string, unknown>;

function argsOf(raw: unknown): Args {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return refuse("E_INVALID_ARGUMENT", "the request body must be an object");
  return raw as Args;
}
const idArg = (args: Args, field: string): string => (isId(args[field]) ? (args[field] as string) : refuse("E_INVALID_ARGUMENT", `${field} must be a UUIDv7`, { field }));
function epochArg(args: Args): number {
  const epoch = args["runtime_epoch"];
  return typeof epoch === "number" && Number.isInteger(epoch) && epoch >= 1 ? epoch : refuse("E_INVALID_ARGUMENT", "runtime_epoch must be a positive integer", { field: "runtime_epoch" });
}
function textArg(args: Args, field: string, max: number): string {
  const value = args[field];
  return typeof value === "string" && value.length <= max ? value : refuse("E_INVALID_ARGUMENT", `${field} must be a string of at most ${max} characters`, { field });
}
const optionalTimeArg = (args: Args, field: string): number | null => {
  const value = args[field];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
};

/** The M8 section 8.4 binding a hook-role request was checked against: the session's current generation and live process. */
function liveSession(tx: DomainTx, sessionId: string, epoch: number): { session: SessionRow; live: boolean } {
  const session = getSession(tx, sessionId) ?? refuse("E_NOT_FOUND", "no session with that session_id", { session_id: sessionId });
  return { session, live: session.epoch === epoch && snapshotOf(session).live };
}

export type RaiseResult = { outcome: "raised" | "updated" | "unapplied"; attention_id: string | null; why?: "not_live" | "state_not_entered" };

const asResult = (r: RaiseOutcome): RaiseResult => ({ outcome: r.outcome === "updated" ? "updated" : "raised", attention_id: r.attention_id });

/**
 * `attention.set` `op: "raise"` (section 4). `question`, `approval`, `blocked`, and `failed` become
 * a hook observation, written in this transaction, and raise through section 3.4. The other
 * reasons raise `requested` or update the open one. Exactly one attention event either way (rule 7).
 */
export function attentionRaise(tx: DomainTx, raw: unknown): RaiseResult {
  const args = argsOf(raw);
  const sessionId = idArg(args, "session_id");
  const epoch = epochArg(args);
  const reason = args["reason"];
  if (!isRaiseReason(reason)) return refuse("E_INVALID_ARGUMENT", "reason is not an attention.set reason", { field: "reason" });
  const summary = normalizeSummary(textArg(args, "summary", 4000));
  const { session, live } = liveSession(tx, sessionId, epoch);
  const now = tx.now();
  const observedAt = optionalTimeArg(args, "observed_at") ?? now;
  const scope = { scope: "agent" as const, agent_id: session.agent_id, task_id: session.task_id };
  const state = STATEFUL_REASONS[reason as RaiseReason];

  if (state !== undefined) {
    // The observation is telemetry and is kept even when it changes nothing (M8 section 6.2 row 18).
    const obs = makeObservation({ session_id: sessionId, runtime_epoch: epoch, source: "hook", channel: "ksp:attention.set", observed_at: observedAt, received_at: now, state, detail: { reason } });
    const row = observationRow(tx.newId(), session.agent_id, obs);
    tx.run("INSERT INTO observations (id, agent_id, source, observed_at, expires_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)", row.id, row.agent_id, row.source, row.observed_at, row.expires_at, row.payload_json);
    if (!live) {
      raiseUnapplied(tx, { ...scope, reason, summary, why: "not_live" });
      return { outcome: "unapplied", attention_id: null, why: "not_live" };
    }
    if (session.state === state) {
      const key = dedupeKey({ ...scope, session_id: sessionId, host_session_id: null, kind: state, reason: null });
      const open = tx.get("SELECT id FROM attention WHERE dedupe_key = ? AND resolved_at IS NULL", key) as { id: string } | undefined;
      if (open !== undefined) {
        return asResult(raiseAttention(tx, { ...scope, session_id: sessionId, host_session_id: null, runtime_id: session.runtime_id, kind: state, reason, summary, source: "hook", channel: "ksp:attention.set", observed_at: observedAt, completion_id: null, status_event_seq: "self", when_open: "update" }));
      }
      raiseUnapplied(tx, { ...scope, reason, summary, why: "state_not_entered" });
      return { outcome: "unapplied", attention_id: null, why: "state_not_entered" };
    }
    const trigger: RuntimeTrigger = state === "failed" ? { kind: "failure_reported", source: "hook" } : { kind: "status", to: state, source: "hook" };
    const step = transitionSession(tx, session, trigger, { channel: "ksp:attention.set", observed_at: observedAt, summary, reason });
    if (step.attention.raised !== null) return asResult(step.attention.raised);
    raiseUnapplied(tx, { ...scope, reason, summary, why: "state_not_entered" });
    return { outcome: "unapplied", attention_id: null, why: "state_not_entered" };
  }

  if (!live) {
    raiseUnapplied(tx, { ...scope, reason, summary, why: "not_live" });
    return { outcome: "unapplied", attention_id: null, why: "not_live" };
  }
  return asResult(
    raiseAttention(tx, {
      ...scope,
      session_id: sessionId,
      host_session_id: null,
      runtime_id: session.runtime_id,
      kind: "requested",
      reason,
      summary,
      source: "hook",
      channel: "ksp:attention.set",
      observed_at: observedAt,
      completion_id: null,
      status_event_seq: "self",
      when_open: "update",
    }),
  );
}

/** Section 4: only the user acknowledges, so role `hook` is refused before any write (M20-C11). `remote` is the user on a paired device (M12, KAI-094; the KSP row gates it at access level respond). */
export const ACKNOWLEDGE_ROLES: readonly string[] = ["desktop", "cli", "remote"];

export function attentionAcknowledge(tx: DomainTx, raw: unknown): { attention_id: string; acknowledged_at: string; resolution: string | null; changed: boolean } {
  const args = argsOf(raw);
  const role = tx.commandMeta?.client_role ?? null;
  if (role === null || !ACKNOWLEDGE_ROLES.includes(role)) {
    return refuse("E_ROLE_FORBIDDEN", "only the user acknowledges attention: roles desktop and cli", { client_role: role });
  }
  const attentionId = idArg(args, "attention_id");
  const row = getAttention(tx, attentionId) ?? refuse("E_NOT_FOUND", "no attention record with that attention_id", { attention_id: attentionId });
  return { attention_id: attentionId, ...acknowledgeAttention(tx, row, role) };
}

interface FaultTarget {
  scope: "agent" | "host";
  agent_id: string | null;
  task_id: string | null;
  session_id: string | null;
  host_session_id: string | null;
  runtime_id: string | null;
}

function faultTarget(tx: DomainTx, args: Args, reason: FaultReason): FaultTarget {
  if (FAULT_SCOPES[reason] === "host") {
    const hostSessionId = reason === "unmanaged" ? textArg(args, "host_session_id", 128) : null;
    if (hostSessionId === "") return refuse("E_INVALID_ARGUMENT", "host_session_id must be non-empty", { field: "host_session_id" });
    return { scope: "host", agent_id: null, task_id: null, session_id: null, host_session_id: hostSessionId, runtime_id: null };
  }
  const sessionId = idArg(args, "session_id");
  const session = getSession(tx, sessionId) ?? refuse("E_NOT_FOUND", "no session with that session_id", { session_id: sessionId });
  return { scope: "agent", agent_id: session.agent_id, task_id: session.task_id, session_id: sessionId, host_session_id: null, runtime_id: session.runtime_id };
}

/**
 * Section 3.2 supervision faults that no runtime transition carries: identity_conflict,
 * live_after_end, host_unresponsive, and unmanaged. (launch_failed, runtime_lost, and
 * epoch_mismatch raise inside their transition.) A repeat while open updates the record.
 */
export function attentionRaiseFault(tx: DomainTx, raw: unknown): RaiseResult {
  const args = argsOf(raw);
  const reason = args["reason"];
  if (!isFaultReason(reason)) return refuse("E_INVALID_ARGUMENT", "reason is not a section 3.2 supervision fault", { field: "reason" });
  const target = faultTarget(tx, args, reason);
  const summary = args["summary"] === undefined || args["summary"] === null ? null : textArg(args, "summary", 4000);
  return asResult(
    raiseAttention(tx, {
      ...target,
      kind: "runtime_fault",
      reason,
      summary,
      source: "coordinator",
      channel: typeof args["channel"] === "string" ? textArg(args, "channel", 128) : "kairosd:supervision",
      observed_at: optionalTimeArg(args, "observed_at") ?? tx.now(),
      completion_id: null,
      status_event_seq: "self",
      when_open: "update",
    }),
  );
}

/** The fault's condition ended (the host link recovered, an unmanaged session was terminated): resolve its record as cleared. */
export function attentionResolveFault(tx: DomainTx, raw: unknown): { attention_id: string | null } {
  const args = argsOf(raw);
  const reason = args["reason"];
  if (!isFaultReason(reason)) return refuse("E_INVALID_ARGUMENT", "reason is not a section 3.2 supervision fault", { field: "reason" });
  const target = faultTarget(tx, args, reason);
  return { attention_id: resolveKey(tx, dedupeKey({ ...target, kind: "runtime_fault", reason }), "cleared") };
}

// ---------------------------------------------------------------- completion contract (M8 section 9)

interface CheckedArtifactIn {
  ok?: unknown;
  root?: unknown;
  path?: unknown;
  sha256?: unknown;
  command?: unknown;
  evidence?: unknown;
  reason?: unknown;
}

const SHA256 = /^[0-9a-f]{64}$/;

/**
 * `agent.report` `kind: "completion"`. kairosd runs `evaluateCompletion` (containment and
 * hashing, outside the writer) and passes its `evaluation`, as stage reports pass their artifact
 * verdict. This handler re-checks every rule it can see, so a completion is stored
 * `verified: true` only when the report and the evaluation agree on every Phase 1 rule. Only a
 * verified one moves the runtime to `completed` (row 8) and raises one `completed` record.
 */
export function reportCompletion(
  tx: DomainTx,
  raw: unknown,
): { completion_id: string; verified: boolean; failing_rules: string[]; state: string; attention_id: string | null } {
  const args = argsOf(raw);
  const sessionId = idArg(args, "session_id");
  const epoch = epochArg(args);
  const session = getSession(tx, sessionId) ?? refuse("E_NOT_FOUND", "no session with that session_id", { session_id: sessionId });
  if (session.epoch !== epoch) return refuse("E_INVALID_ARGUMENT", "runtime_epoch is not the session's current generation", { field: "runtime_epoch" });

  const failing: string[] = [];
  const claimed = args["claimed_outcome"];
  const claimedOutcome = typeof claimed === "string" ? claimed : "";
  if (claimedOutcome.length > 8000) return refuse("E_INVALID_ARGUMENT", "claimed_outcome is over 8000 characters", { field: "claimed_outcome" });
  if (claimedOutcome.trim() === "") failing.push("claimed_outcome is empty");
  const risks = args["remaining_risks"];
  const remainingRisks = Array.isArray(risks) && risks.every((r) => typeof r === "string") ? (risks as string[]) : null;
  if (remainingRisks === null) failing.push("remaining_risks is not a list of strings");

  const named = Array.isArray(args["validation_artifacts"]) ? (args["validation_artifacts"] as unknown[]) : [];
  if (named.length > MAX_VALIDATION_ARTIFACTS) return refuse("E_INVALID_ARGUMENT", `more than ${MAX_VALIDATION_ARTIFACTS} validation artifacts`, { field: "validation_artifacts" });
  const evaluation = (typeof args["evaluation"] === "object" && args["evaluation"] !== null ? args["evaluation"] : {}) as { verified?: unknown; failing_rules?: unknown; artifacts?: unknown };
  const checked = Array.isArray(evaluation.artifacts) ? (evaluation.artifacts as CheckedArtifactIn[]) : [];
  if (named.length === 0) failing.push("no validation artifact");
  if (checked.length !== named.length) failing.push("the evaluation does not cover every named artifact");
  const artifacts = checked.map((a, i) => {
    const ok = a.ok === true && (a.root === "workspace" || a.root === "task") && typeof a.path === "string" && typeof a.sha256 === "string" && SHA256.test(a.sha256);
    if (!ok) failing.push(`artifact ${i} is not resolved and hashed`);
    return ok
      ? { ref: named[i] ?? null, ok: true, root: a.root, path: a.path, sha256: a.sha256, command: typeof a.command === "string" ? a.command : null }
      : { ref: named[i] ?? null, ok: false, evidence: typeof a.evidence === "string" ? a.evidence : "absent", reason: typeof a.reason === "string" ? a.reason : "refused" };
  });
  if (evaluation.verified !== true) {
    const rules = Array.isArray(evaluation.failing_rules) ? evaluation.failing_rules.filter((r): r is string => typeof r === "string") : [];
    failing.push(...(rules.length > 0 ? rules : ["the evaluation did not verify the report"]));
  }
  const failingRules = [...new Set(failing)];
  const verified = failingRules.length === 0;

  const observed = typeof args["observed"] === "object" && args["observed"] !== null ? args["observed"] : null;
  const headOid = typeof args["head_oid"] === "string" ? args["head_oid"] : null;
  const completionId = tx.newId();
  const now = tx.now();
  const observedJson = { observed_diff: observed, dirty_hash: null, policy_findings: [], policy: "not_run" };
  tx.run(
    `INSERT INTO completions (id, agent_id, session_id, runtime_id, claimed_outcome, validation_artifacts_json, remaining_risks_json, head_oid,
       observed_json, verified, failed_rules_json, review_state, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unreviewed', ?, ?)`,
    completionId,
    session.agent_id,
    sessionId,
    session.runtime_id,
    claimedOutcome,
    JSON.stringify(artifacts),
    JSON.stringify(remainingRisks ?? []),
    headOid,
    JSON.stringify(observedJson),
    verified ? 1 : 0,
    verified ? null : JSON.stringify(failingRules),
    now,
    now,
  );
  tx.appendEvent("completion.recorded", { type: "agent", id: session.agent_id }, {
    completion_id: completionId,
    agent_id: session.agent_id,
    task_id: session.task_id,
    session_id: sessionId,
    runtime_id: session.runtime_id,
    claimed_outcome: claimedOutcome,
    validation_artifacts: artifacts,
    remaining_risks: remainingRisks ?? [],
    head_oid: headOid,
    observed: observedJson,
    verified,
    failing_rules: failingRules,
    review_state: "unreviewed",
  });
  if (!verified) {
    // Stored and labeled "claimed, not verified"; runtime state unchanged; no attention (section 9).
    return { completion_id: completionId, verified, failing_rules: failingRules, state: session.state, attention_id: null };
  }
  const step = transitionSession(tx, session, { kind: "completion_accepted" }, { channel: "ksp:agent.report", completion_id: completionId, summary: claimedOutcome });
  return { completion_id: completionId, verified, failing_rules: [], state: step.result.state, attention_id: step.attention.raised?.attention_id ?? null };
}

// ---------------------------------------------------------------- KAI-156 notices (`kairos notify`)

const NOTICE_FILE_NAME = /^[^/\\\0]+\.md$/i;
const NOTICE_FILE_PATH = /^notices\/[0-9a-f-]{36}\/[^/\\\0]+\.md$/i;

function noticeFileArg(args: Args): AttentionNoticeFile | null {
  const raw = args["file"];
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return refuse("E_INVALID_ARGUMENT", "file must be an object or null", { field: "file" });
  const f = raw as Record<string, unknown>;
  const name = f["name"];
  const path = f["path"];
  const bytes = f["bytes"];
  const sha = f["sha256"];
  const source = f["source_path"];
  if (typeof name !== "string" || name.length > NOTICE_FILE_NAME_MAX || !NOTICE_FILE_NAME.test(name)) return refuse("E_INVALID_ARGUMENT", "file.name must be a .md file name", { field: "file.name" });
  if (typeof path !== "string" || !NOTICE_FILE_PATH.test(path)) return refuse("E_INVALID_ARGUMENT", "file.path must be notices/<command_id>/<name>.md", { field: "file.path" });
  if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes < 0 || bytes > NOTICE_FILE_MAX_BYTES) return refuse("E_INVALID_ARGUMENT", `file.bytes must be 0 to ${NOTICE_FILE_MAX_BYTES}`, { field: "file.bytes" });
  if (typeof sha !== "string" || !SHA256.test(sha)) return refuse("E_INVALID_ARGUMENT", "file.sha256 must be a SHA-256 hex digest", { field: "file.sha256" });
  if (typeof source !== "string" || !isAbsolutePath(source) || source.length > 4096) return refuse("E_INVALID_ARGUMENT", "file.source_path must be an absolute path", { field: "file.source_path" });
  return { name, path, bytes, sha256: sha, source_path: source };
}

export type NoticeResult = { attention_id: string; scope: "agent" | "task"; task_id: string; agent_id: string | null; summary: string; notice: AttentionNotice };

/**
 * `attention.notify` (KAI-156): a notice someone sends the user with `kairos notify`. It raises one
 * new `requested` record with reason `notify` (its own dedupe key, so every notice is its own
 * record and its own `attention.raised`, which M20 device delivery routes by the notice class).
 * kairosd passes `agent_id` and `session_id` from an agent's report token, never from the body:
 * then the record is agent-scoped and names that agent; otherwise it is task-scoped.
 */
function autoClearMinutesArg(args: Args): number | null | undefined {
  const value = args["auto_clear_minutes"];
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= NOTICE_AUTO_CLEAR_MAX_MINUTES) return value;
  return refuse("E_INVALID_ARGUMENT", `auto_clear_minutes must be whole minutes from 1 to ${NOTICE_AUTO_CLEAR_MAX_MINUTES}, or null`, { field: "auto_clear_minutes" });
}

function clearUnseenArg(args: Args): boolean | undefined {
  const value = args["clear_unseen"];
  if (value === undefined) return undefined;
  if (typeof value === "boolean") return value;
  return refuse("E_INVALID_ARGUMENT", "clear_unseen must be true or false", { field: "clear_unseen" });
}

export function attentionNotify(tx: DomainTx, raw: unknown): NoticeResult {
  const args = argsOf(raw);
  const taskId = idArg(args, "task_id");
  const task = tx.get("SELECT id FROM tasks WHERE id = ?", taskId) as { id: string } | undefined;
  if (task === undefined) return refuse("E_NOT_FOUND", "no task with that task_id", { task_id: taskId });
  const title = textArg(args, "title", NOTICE_TITLE_MAX).trim();
  if (title === "") return refuse("E_INVALID_ARGUMENT", "title must not be empty", { field: "title" });
  const body = textArg(args, "body", NOTICE_BODY_MAX);
  const file = noticeFileArg(args);
  const autoClearMinutes = autoClearMinutesArg(args);
  const clearUnseen = clearUnseenArg(args);
  let agentId: string | null = null;
  let sessionId: string | null = null;
  if (args["agent_id"] !== undefined && args["agent_id"] !== null) {
    agentId = idArg(args, "agent_id");
    const agent = tx.get("SELECT task_id FROM agents WHERE id = ?", agentId) as { task_id: string } | undefined;
    if (agent === undefined) return refuse("E_NOT_FOUND", "no agent with that agent_id", { agent_id: agentId });
    if (agent.task_id !== taskId) return refuse("E_ROLE_FORBIDDEN", "an agent sends notices only on its own task", { task_id: taskId });
    if (args["session_id"] !== undefined && args["session_id"] !== null) {
      sessionId = idArg(args, "session_id");
      const session = getSession(tx, sessionId);
      if (session === undefined || session.agent_id !== agentId) sessionId = null; // Informational only.
    }
  }
  const notice: AttentionNotice = {
    title,
    body,
    file,
    ...(autoClearMinutes !== undefined ? { auto_clear_minutes: autoClearMinutes } : {}),
    ...(clearUnseen === true ? { clear_unseen: true } : {}),
  };
  const summary = normalizeSummary(body.trim() === "" ? title : `${title}: ${body.trim().replace(/\s+/g, " ")}`);
  const scope = agentId === null ? "task" as const : "agent" as const;
  const raised = raiseAttention(tx, {
    scope,
    agent_id: agentId,
    task_id: taskId,
    session_id: sessionId,
    host_session_id: null,
    // Never a runtime: a notice outlives the session that sent it (supersedeEarlierGenerations skips it).
    runtime_id: null,
    kind: "requested",
    reason: NOTICE_REASON,
    summary,
    source: agentId === null ? "coordinator" : "hook",
    channel: "ksp:attention.notify",
    observed_at: tx.now(),
    completion_id: null,
    status_event_seq: "self",
    when_open: "update",
    dedupe_key: `notice:${tx.newId()}`,
    notice,
  });
  return { attention_id: raised.attention_id, scope, task_id: taskId, agent_id: agentId, summary, notice };
}

export type NoticeViewResult = { updated_count: number; attention_ids: string[]; viewed_at: string };

/**
 * KAI-231: marks open `kairos notify` notices on a task (or one notice by attention_id) as viewed
 * when the user clicks the task or opens the notice's file, without resolving them immediately.
 */
export function attentionNoticeView(tx: DomainTx, raw: unknown): NoticeViewResult {
  const args = argsOf(raw);
  const role = tx.commandMeta?.client_role ?? null;
  if (role === null || !ACKNOWLEDGE_ROLES.includes(role)) {
    return refuse("E_ROLE_FORBIDDEN", "only the user marks notices viewed: roles desktop and cli", { client_role: role });
  }
  const hasTask = args["task_id"] !== undefined && args["task_id"] !== null;
  const hasAttention = args["attention_id"] !== undefined && args["attention_id"] !== null;
  if (!hasTask && !hasAttention) {
    return refuse("E_INVALID_ARGUMENT", "task_id or attention_id is required", { field: "task_id" });
  }
  const taskId = hasTask ? idArg(args, "task_id") : null;
  const attentionId = hasAttention ? idArg(args, "attention_id") : null;
  let rows: AttentionRow[];
  if (attentionId !== null) {
    const row = getAttention(tx, attentionId) ?? refuse("E_NOT_FOUND", "no attention record with that attention_id", { attention_id: attentionId });
    if (taskId !== null && row.task_id !== taskId) {
      return refuse("E_NOT_FOUND", "that attention record does not belong to that task_id", { task_id: taskId });
    }
    rows = row.resolved_at === null && row.kind === "requested" && row.reason === NOTICE_REASON ? [row] : [];
  } else {
    const task = tx.get("SELECT id FROM tasks WHERE id = ?", taskId!) as { id: string } | undefined;
    if (task === undefined) return refuse("E_NOT_FOUND", "no task with that task_id", { task_id: taskId });
    rows = tx.all(
      "SELECT * FROM attention WHERE task_id = ? AND kind = 'requested' AND reason = ? AND resolved_at IS NULL",
      taskId!,
      NOTICE_REASON,
    ) as AttentionRow[];
  }
  const now = tx.now();
  const viewedAt = new Date(now).toISOString();
  const updatedIds: string[] = [];
  for (const row of rows) {
    if (row.notice_json == null) continue;
    let parsed: AttentionNotice;
    try {
      parsed = JSON.parse(row.notice_json) as AttentionNotice;
    } catch {
      continue;
    }
    if (typeof parsed.viewed_at === "string" && parsed.viewed_at !== "") continue;
    const nextNotice: AttentionNotice = { ...parsed, viewed_at: viewedAt };
    const nextJson = JSON.stringify(nextNotice);
    tx.run("UPDATE attention SET notice_json = ?, updated_at = ? WHERE id = ? AND resolved_at IS NULL", nextJson, now, row.id);
    tx.appendEvent(
      "attention.updated",
      { type: "attention", id: row.id },
      {
        attention_id: row.id,
        scope: row.scope,
        agent_id: row.agent_id,
        task_id: row.task_id,
        reason: row.reason,
        summary: row.summary,
        raise_count: row.raise_count,
        notice: nextNotice,
        updated_at: viewedAt,
      },
    );
    updatedIds.push(row.id);
  }
  return { updated_count: updatedIds.length, attention_ids: updatedIds, viewed_at: viewedAt };
}

/**
 * KAI-231: resolves open `kairos notify` notices past their auto-clear deadline.
 */
export function sweepExpiredNotices(tx: DomainTx, raw: unknown): { cleared: number; attention_ids: string[] } {
  const args = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const enabled = args["enabled"] !== false;
  if (!enabled) return { cleared: 0, attention_ids: [] };
  const rawDefault = args["default_minutes"];
  const defaultMinutes = typeof rawDefault === "number" && Number.isInteger(rawDefault) && rawDefault >= 1 && rawDefault <= NOTICE_AUTO_CLEAR_MAX_MINUTES
    ? rawDefault
    : NOTICE_AUTO_CLEAR_DEFAULT_MINUTES;
  const requireViewed = args["require_viewed"] !== false;
  const now = tx.now();
  const rows = tx.all(
    "SELECT * FROM attention WHERE kind = 'requested' AND reason = ? AND resolved_at IS NULL",
    NOTICE_REASON,
  ) as AttentionRow[];
  const clearedIds: string[] = [];
  for (const row of rows) {
    if (row.notice_json == null) continue;
    let notice: AttentionNotice;
    try {
      notice = JSON.parse(row.notice_json) as AttentionNotice;
    } catch {
      continue;
    }
    const minutes = notice.auto_clear_minutes === undefined ? defaultMinutes : notice.auto_clear_minutes;
    if (minutes === null || typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) continue;
    const ttlMs = minutes * 60_000;
    const mustView = requireViewed && notice.clear_unseen !== true;
    if (mustView) {
      const viewedMs = typeof notice.viewed_at === "string" ? Date.parse(notice.viewed_at) : NaN;
      if (!Number.isFinite(viewedMs) || now - viewedMs < ttlMs) continue;
    } else if (now - row.raised_at < ttlMs) {
      continue;
    }
    resolveAttention(tx, row, "cleared");
    clearedIds.push(row.id);
  }
  return { cleared: clearedIds.length, attention_ids: clearedIds };
}
