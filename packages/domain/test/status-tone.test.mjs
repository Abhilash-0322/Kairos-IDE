// KAI-127 (the maintainer, 2026-12-03): the status colors, one rule for every surface.
//   working (blue)      created, starting, running
//   needs-you (orange)  a permission prompt, a question, or a block the agent reported itself
//   review (green)      a finished turn or completion whose open record is unread: "ready for review"
//   idle (gray)         the same once viewed (acknowledged); sleeping, cancelled
//   error (red)         failed; a turn a provider ended on an error; a runtime Kairos lost
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PROVIDER_ERROR_EVENTS,
  RUNTIME_STATES,
  STATUS_TONES,
  assertStatusView,
  attentionCounts,
  attentionRecordWord,
  attentionTone,
  attentionUnread,
  attentionWord,
  awaitingReview,
  formatStatus,
  isErrorStatus,
  isProviderErrorChannel,
  leadAttention,
  statusStateWord,
  statusTone,
  unreadReviewRecord,
  urgentTone,
} from "@kairos/domain";

const NOW = Date.parse("2026-12-03T20:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const MIN = 60_000;

function view(over = {}) {
  const state = over.state ?? "running";
  const v = {
    state,
    activity: "known",
    source: "hook",
    channel: "claude:hook:Stop",
    since: iso(NOW - 4 * MIN),
    confirmed_at: iso(NOW - 3 * MIN),
    stale: false,
    provider_state: null,
    corroboration: "not_required",
    ended: null,
    exit_code: null,
    completion: null,
    wait_reason: state === "waiting_input" ? "turn_end" : null,
    ...over,
  };
  assertStatusView(v);
  return v;
}

/** An attention record as task.get and agent.get carry it (M20 section 3.5). */
function record(kind, over = {}) {
  return {
    attention_id: `att-${kind}`,
    kind,
    reason: null,
    channel: "claude:hook:Stop",
    raised_at: iso(NOW - 3 * MIN),
    updated_at: iso(NOW - 3 * MIN),
    acknowledged_at: null,
    resolved_at: null,
    ...over,
  };
}
const read = (r, at = NOW - MIN) => ({ ...r, acknowledged_at: iso(at), updated_at: iso(at) });

test("every runtime state has a tone, and every tone is a known one", () => {
  for (const state of RUNTIME_STATES) assert.ok(STATUS_TONES.includes(statusTone(view({ state }))), state);
  assert.equal(statusTone(null), "unknown");
  assert.equal(statusTone(undefined), "unknown");
  assert.equal(statusTone(view({ state: "running", stale: true })), "stale", "stale wins over the state (rule 2)");
});

test("blue: created, starting, and running are working", () => {
  for (const state of ["created", "starting", "running"]) assert.equal(statusTone(view({ state, source: "process" })), "working", state);
});

test("orange: a permission prompt, a question, and a block the agent reported need the user", () => {
  assert.equal(statusTone(view({ state: "waiting_approval", channel: "claude:hook:PermissionRequest" })), "needs-you");
  assert.equal(statusTone(view({ state: "waiting_input", wait_reason: "question", channel: "claude:hook:PreToolUse" })), "needs-you");
  assert.equal(statusTone(view({ state: "blocked", channel: "ksp:attention.set" })), "needs-you");
  assert.equal(statusTone(view({ state: "blocked", channel: "ksp:agent.report" })), "needs-you");
  // A question stays orange whatever its record says.
  assert.equal(statusTone(view({ state: "waiting_input", wait_reason: "question" }), [record("waiting_input", { reason: "question" })]), "needs-you");
});

test("green until viewed, then gray: a finished turn and a completion", () => {
  const turn = view({ state: "waiting_input" });
  assert.equal(statusTone(turn, [record("waiting_input")]), "review", "an unread turn-end record reads ready for review");
  assert.equal(statusTone(turn, [read(record("waiting_input"))]), "idle", "an acknowledged one reads idle");
  assert.equal(statusTone(turn, []), "idle", "no open record: nothing new to look at");
  assert.equal(statusTone(turn), "idle", "a surface without records never claims review");
  assert.equal(statusTone(turn, [{ ...record("waiting_input"), resolved_at: iso(NOW) }]), "idle", "a resolved record does not count");
  assert.equal(statusTone(view({ state: "waiting_input", wait_reason: null }), [record("waiting_input")]), "review", "an older daemon's view with no reason");
  const done = view({ state: "completed", channel: "ksp:agent.report", completion: { completion_id: "01a23e6a-d67d-76a5-ae88-ca4d4b45f34b", verified: true } });
  assert.equal(statusTone(done, [record("completed", { channel: "ksp:agent.report" })]), "review");
  assert.equal(statusTone(done, []), "idle", "an acknowledged completion record is resolved, so the completion reads idle");
  // A record of another kind never makes a turn end green.
  assert.equal(statusTone(turn, [record("requested", { reason: "other" })]), "idle");
});

test("a record reopened after its acknowledgment is unread again", () => {
  const acked = read(record("waiting_input"), NOW - 2 * MIN);
  assert.equal(attentionUnread(acked), false);
  const reopened = { ...acked, updated_at: iso(NOW - MIN) };
  assert.equal(attentionUnread(reopened), true, "updated_at past acknowledged_at");
  assert.equal(statusTone(view({ state: "waiting_input" }), [reopened]), "review");
  assert.equal(attentionUnread({ ...acked, updated_at: undefined }), false, "no updated_at: the acknowledgment stands");
});

test("gray: sleeping and cancelled runtimes, whatever their exit code (P-4)", () => {
  assert.equal(statusTone(view({ state: "sleeping", source: "process", ended: "exited", exit_code: 0 })), "idle");
  assert.equal(statusTone(view({ state: "sleeping", source: "process", ended: "exited", exit_code: 1 })), "idle");
  assert.equal(statusTone(view({ state: "sleeping", source: "process", ended: "host_drain" })), "idle");
  assert.equal(statusTone(view({ state: "cancelled", source: "process", ended: "terminated" })), "idle");
});

test("red: failed, a provider's error event, and a lost runtime", () => {
  assert.equal(statusTone(view({ state: "failed", channel: "ksp:agent.report" })), "error");
  assert.equal(statusTone(view({ state: "failed", source: "process", ended: "killed" })), "error", "a signal death");
  assert.equal(statusTone(view({ state: "blocked", channel: "claude:hook:StopFailure", provider_state: "StopFailure" })), "error", "Claude's API error hook");
  assert.equal(statusTone(view({ state: "blocked", source: "transcript", channel: "claude:transcript:assistant:api_error" })), "error", "Claude's transcript API error");
  assert.equal(statusTone(view({ state: "blocked", source: "transcript", channel: "kimi:wire:turn.ended.failed" })), "error", "Kimi's failed turn");
  assert.equal(statusTone(view({ state: "sleeping", source: "process", ended: "runtime_lost" })), "error");
  assert.equal(statusTone(view({ state: "sleeping", source: "process", ended: "epoch_mismatch" })), "error");
  assert.equal(isErrorStatus(view({ state: "blocked", channel: "ksp:attention.set" })), false);
  assert.deepEqual([...PROVIDER_ERROR_EVENTS], ["StopFailure", "assistant:api_error", "turn.ended.failed"]);
  assert.equal(isProviderErrorChannel("codex:hook:Stop"), false);
  assert.equal(isProviderErrorChannel("StopFailure"), false, "a bare value is no channel");
  assert.equal(isProviderErrorChannel(null), false);
});

test("words: ready for review while unread, idle once viewed, error for a provider error event", () => {
  const turn = view({ state: "waiting_input" });
  assert.match(formatStatus(turn, NOW, undefined, [record("waiting_input")]), /^ready for review · hook · 3 min$/);
  assert.match(formatStatus(turn, NOW, undefined, [read(record("waiting_input"))]), /^idle · hook · /);
  assert.match(formatStatus(turn, NOW), /^idle · hook · /, "without records, as the CLI's session list renders it");
  assert.equal(statusStateWord(turn, [record("waiting_input")]), "ready for review");
  assert.equal(statusStateWord(turn), "idle");
  assert.match(formatStatus(view({ state: "blocked", channel: "claude:hook:StopFailure" }), NOW), /^error · hook · /);
  assert.match(formatStatus(view({ state: "blocked", channel: "ksp:attention.set" }), NOW), /^blocked · hook · /);
  assert.equal(attentionWord("waiting_input", null), "idle");
  assert.equal(attentionWord("waiting_input", null, true), "ready for review");
  assert.equal(attentionWord("waiting_input", "question", true), "question");
  assert.equal(attentionRecordWord(record("waiting_input")), "ready for review");
  assert.equal(attentionRecordWord(read(record("waiting_input"))), "idle");
  assert.equal(attentionRecordWord(record("blocked", { channel: "claude:hook:StopFailure" })), "error");
  assert.equal(attentionRecordWord(record("blocked", { channel: "ksp:attention.set" })), "blocked");
  assert.equal(attentionRecordWord(record("waiting_approval")), "needs approval");
});

test("records: each kind's tone, what still counts, and the badge's lead record", () => {
  assert.equal(attentionTone(record("failed")), "error");
  assert.equal(attentionTone(record("runtime_fault", { reason: "runtime_lost" })), "error");
  assert.equal(attentionTone(record("blocked", { channel: "claude:transcript:assistant:api_error" })), "error");
  assert.equal(attentionTone(record("blocked", { channel: "ksp:attention.set" })), "needs-you");
  assert.equal(attentionTone(record("waiting_approval")), "needs-you");
  assert.equal(attentionTone(record("requested", { reason: "incomplete" })), "needs-you");
  assert.equal(attentionTone(record("waiting_input", { reason: "question" })), "needs-you");
  assert.equal(attentionTone(read(record("waiting_input", { reason: "question" }))), "needs-you", "a seen question still needs an answer");
  assert.equal(attentionTone(record("waiting_input")), "review");
  assert.equal(attentionTone(read(record("waiting_input"))), "idle");
  assert.equal(attentionTone(record("completed")), "review");

  assert.equal(attentionCounts(read(record("waiting_input"))), false, "a viewed finished turn needs nothing");
  assert.equal(attentionCounts(record("waiting_input")), true);
  assert.equal(attentionCounts(read(record("waiting_approval"))), true, "an acknowledged approval still waits");
  assert.equal(attentionCounts({ ...record("failed"), resolved_at: iso(NOW) }), false, "resolved records never count");

  assert.equal(leadAttention(undefined), null);
  assert.equal(leadAttention([read(record("waiting_input"))]), null);
  const newer = record("waiting_input", { attention_id: "b", raised_at: iso(NOW - MIN) });
  const question = record("waiting_input", { attention_id: "q", reason: "question", raised_at: iso(NOW - 5 * MIN) });
  const failed = record("failed", { attention_id: "f", raised_at: iso(NOW - 9 * MIN) });
  assert.equal(leadAttention([question, newer])?.attention_id, "q", "needs-you outranks review, however new");
  assert.equal(leadAttention([newer, failed, question])?.attention_id, "f", "error outranks everything");
  assert.equal(leadAttention([record("requested", { attention_id: "old", raised_at: iso(NOW - 9 * MIN) }), record("requested", { attention_id: "new" })])?.attention_id, "new", "the newest among equals");
});

test("urgentTone orders error, then needs-you, then review", () => {
  assert.equal(urgentTone(null, null), null);
  assert.equal(urgentTone(null, "review"), "review");
  assert.equal(urgentTone("review", "needs-you"), "needs-you");
  assert.equal(urgentTone("error", "needs-you"), "error");
  assert.equal(urgentTone("idle", "review"), "review");
});

test("what viewing marks: an open, unread finished turn or completion, never a question", () => {
  assert.equal(unreadReviewRecord(record("waiting_input")), true);
  assert.equal(unreadReviewRecord(record("completed")), true);
  assert.equal(unreadReviewRecord(read(record("waiting_input"))), false);
  assert.equal(unreadReviewRecord(record("waiting_input", { reason: "question" })), false);
  assert.equal(unreadReviewRecord(record("waiting_approval")), false);
  assert.equal(unreadReviewRecord(record("failed")), false);
  assert.equal(unreadReviewRecord({ ...record("waiting_input"), resolved_at: iso(NOW) }), false);
  assert.equal(awaitingReview(view({ state: "running" }), [record("waiting_input")]), false, "only a finished turn or a completion reads review");
});
