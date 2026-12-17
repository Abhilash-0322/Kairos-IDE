// Prepared only. Needs the reviewed committed attention dependency and a test slot.
import assert from "node:assert/strict";
import { test } from "node:test";
import { formatStatus as sharedFormatStatus } from "@kairos/domain";
import { formatStatus, matchTaskStatus } from "../dist/status.js";
import { agent, completion, snapshot, status, COMPLETION, KEY, NOW, RUNTIME, SESSION, TASK } from "./status-fixtures.mjs";

test("an exact resolved generation delegates source, age, stale and unverified markers to the shared formatter", () => {
  for (const view of [status(), status({ stale: true }), status({ state: "running", activity: "unknown", source: "process", channel: "pty:host", corroboration: "not_required" })]) {
    const match = matchTaskStatus(KEY, TASK, snapshot([agent({ status: view })]));
    assert.ok(match);
    assert.equal(formatStatus({ ...KEY, state: "running" }, NOW, match), sharedFormatStatus(view, NOW));
  }
});

test("missing, wrong-task, wrong-session, stale-epoch and ambiguous status cannot join", () => {
  const view = status();
  const cases = [
    null, {}, { task: { task_id: TASK } }, { task: { ...snapshot().task, task_id: "another-task" } },
    snapshot([agent({ task_id: "another-task" })]), snapshot([agent({ status: null })]),
    snapshot([agent({ status_runtime: null, runtime: KEY })]), snapshot([agent({ status_runtime: undefined, runtime: KEY })]),
    snapshot([agent({ status_runtime: { ...KEY, session_id: "another-session", runtime_id: RUNTIME }, provider_session_id: SESSION })]),
    snapshot([agent({ status_runtime: { ...KEY, runtime_epoch: 1, runtime_id: RUNTIME } })]),
    snapshot([agent({ status_runtime: { ...KEY } })]), snapshot([agent({ status: { ...view, confirmed_at: undefined } })]),
    snapshot([agent({ status: { ...view, source: "invented-source" } })]), snapshot([agent({ status: { ...view, confirmed_at: "not-a-time" } })]),
    snapshot([agent(), agent()]),
  ];
  for (const response of cases) {
    assert.equal(matchTaskStatus(KEY, TASK, response), undefined);
    assert.equal(formatStatus({ ...KEY, state: "running" }, NOW, matchTaskStatus(KEY, TASK, response)), "running · kairosd · age unknown");
  }
  const match = matchTaskStatus(KEY, TASK, snapshot());
  assert.equal(formatStatus({ ...KEY, runtime_epoch: 3, state: "running" }, NOW, match), "running · kairosd · age unknown");
  assert.equal(matchTaskStatus({ ...KEY, runtime_epoch: 0 }, TASK, snapshot()), undefined);
});

test("ended status joins status_runtime even when live runtime is null; only normalized checked artifact paths reach shared formatting", () => {
  const view = status({ state: "completed", source: "process", channel: "pty:exit", corroboration: "not_required", ended: "exited", exit_code: 0, completion: { completion_id: COMPLETION, verified: true } });
  const detail = completion({ validation_artifacts: [
    { ok: true, path: "evidence/normalized.json", ref: { path: "raw-input.txt" } },
    { ok: true, path: "evidence/command.log", ref: { command: "test", output_path: "raw-output.txt" } },
    { ok: false, path: "refused.txt" }, { path: "unchecked.txt" }, { ref: { path: "raw-only.txt" } },
  ] });
  const response = snapshot([agent({ runtime: null, status: view, latest_completion: detail })]);
  const original = structuredClone(response);
  const match = matchTaskStatus(KEY, TASK, response);
  assert.ok(match);
  assert.deepEqual(match.completion, { claimed_outcome: "validation passed", validation_artifacts: [{ path: "evidence/normalized.json" }, { path: "evidence/command.log" }] });
  assert.equal(formatStatus({ ...KEY, state: "exited" }, NOW, match), sharedFormatStatus(view, NOW, match.completion));
  assert.doesNotMatch(formatStatus({ ...KEY, state: "exited" }, NOW, match), /raw-|refused\.txt|unchecked\.txt/);
  assert.deepEqual(response, original, "the read adapter never rewrites the daemon snapshot");
});

test("previous or inconsistent completion details never attach to the current generation", () => {
  const view = status({ completion: { completion_id: COMPLETION, verified: true } });
  for (const detail of [completion({ completion_id: "older-completion" }), completion({ runtime_id: "older-runtime" }), completion({ session_id: "another-session" }), completion({ verified: false }), completion({ validation_artifacts: [{ ok: false, ref: { path: "unchecked.txt" } }] })]) {
    const match = matchTaskStatus(KEY, TASK, snapshot([agent({ status: view, latest_completion: detail })]));
    assert.ok(match);
    assert.equal(match.completion, undefined);
    assert.equal(formatStatus({ ...KEY, state: "running" }, NOW, match), sharedFormatStatus(view, NOW));
  }
});

test("a completion claim stays unverified and does not replace resolved runtime state", () => {
  const view = status({ state: "running", activity: "unknown", completion: { completion_id: COMPLETION, verified: false } });
  const detail = completion({ verified: false, validation_artifacts: [{ ok: false, ref: { output_path: "unresolved.txt" } }] });
  const match = matchTaskStatus(KEY, TASK, snapshot([agent({ status: view, latest_completion: detail })]));
  assert.ok(match);
  assert.equal(formatStatus({ ...KEY, state: "running" }, NOW, match), sharedFormatStatus(view, NOW, match.completion));
  assert.match(formatStatus({ ...KEY, state: "running" }, NOW, match), /running, activity unknown.*claimed, not verified: validation passed/);
});

// KAI-127 (M20 section 7 rule 7): the CLI passes the agent's attention records to the shared
// formatter, so an unviewed finished turn reads "ready for review" here exactly as in the app.
test("an unviewed finished turn reads ready for review, and idle once viewed, as in the app", () => {
  const view = status({ state: "waiting_input", wait_reason: "turn_end" });
  const unread = { attention_id: "att-1", kind: "waiting_input", reason: null, resolved_at: null, acknowledged_at: null, raised_at: view.since, updated_at: view.since };
  const viewed = { ...unread, acknowledged_at: new Date(NOW).toISOString(), updated_at: new Date(NOW).toISOString() };
  const fresh = matchTaskStatus(KEY, TASK, snapshot([agent({ status: view, attention: [unread] })]));
  assert.equal(formatStatus({ ...KEY, state: "running" }, NOW, fresh), sharedFormatStatus(view, NOW, undefined, [unread]));
  assert.match(formatStatus({ ...KEY, state: "running" }, NOW, fresh), /^ready for review · /);
  const seen = matchTaskStatus(KEY, TASK, snapshot([agent({ status: view, attention: [viewed] })]));
  assert.match(formatStatus({ ...KEY, state: "running" }, NOW, seen), /^idle · /);
});
