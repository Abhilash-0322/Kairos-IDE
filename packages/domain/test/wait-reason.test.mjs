// KAI-105 (the maintainer 2026-11-30): StatusView.wait_reason, M8 section 8.5. A waiting_input view says
// why the agent waits: `turn_end` (Idle) or `question` (Question); every other state is null. The
// label never changes state: each sequence here also checks the state the resolver already chose.
// The wait-reason map is written out here as an adapter would pass it (packages/providers has the
// real ones); expected values come from the rule's text, never from the code under test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyProcessTrigger, makeObservation, observationWaitReason, recordObservation, startTracker, statusAt, statusPolicy, statusViewProblems } from "@kairos/domain";

const S = "0193a0c0-0000-7000-8000-0000000000a5";
const T0 = Date.parse("2026-11-30T21:57:00.000Z");
const at = (sec) => T0 + sec * 1000;

const MAP = {
  Stop: "turn_end",
  "Notification[notification_type=idle_prompt]": "turn_end",
  "PostToolUseFailure[is_interrupt=true]": "turn_end",
  "system:turn_duration": "turn_end",
  "PreToolUse[tool_name=AskUserQuestion]": "question",
  "assistant:ask_user": "question",
};
const POLICY = { ...statusPolicy(), waitReasons: MAP };

/** Hook and transcript observations a Claude turn produces: [source, sec, state, provider_state, ends]. */
const STOP = (sec) => ["hook", sec, "waiting_input", "Stop", "turn"];
const IDLE_PROMPT = (sec) => ["hook", sec, "waiting_input", "Notification[notification_type=idle_prompt]", null];
const ASK = (sec) => ["hook", sec, "waiting_input", "PreToolUse[tool_name=AskUserQuestion]", null];
const ASK_TRANSCRIPT = (sec) => ["transcript", sec, "waiting_input", "assistant:ask_user", null];
const ESC = (sec) => ["hook", sec, "waiting_input", "PostToolUseFailure[is_interrupt=true]", "turn"];
const TURN_DURATION = (sec) => ["transcript", sec, "waiting_input", "system:turn_duration", "turn"];
const PROMPT = (sec) => ["hook", sec, "running", "UserPromptSubmit", null];

function play(steps, policy = POLICY) {
  let t = startTracker(S, 1, at(-2));
  t = applyProcessTrigger(t, { kind: "spawn_sent" }, at(-1), { channel: "pty:spawn" }).tracker;
  t = applyProcessTrigger(t, { kind: "host_running" }, at(0), { channel: "host:attached" }).tracker;
  for (const [source, sec, state, provider_state, ends, extra = {}] of steps) {
    const obs = makeObservation({ session_id: S, runtime_epoch: 1, source, channel: extra.channel ?? `claude:${source}:${provider_state}`, observed_at: at(sec), state, provider_state, ends, ...(extra.detail ? { detail: extra.detail } : {}) }, policy);
    t = recordObservation(t, obs, at(sec), policy).tracker;
  }
  return t;
}

function viewAfter(steps, sec, policy = POLICY) {
  const { view } = statusAt(play(steps, policy), at(sec), policy);
  assert.deepEqual(statusViewProblems(view), [], JSON.stringify(view));
  return view;
}

test("a finished turn is Idle: Stop, then the 60 s idle_prompt reminder (the 2026-11-30 21:57 case)", () => {
  const steps = [PROMPT(1), STOP(15), TURN_DURATION(15)];
  assert.deepEqual([viewAfter(steps, 16).state, viewAfter(steps, 16).wait_reason], ["waiting_input", "turn_end"]);
  const later = viewAfter([...steps, IDLE_PROMPT(75)], 80);
  assert.deepEqual([later.state, later.wait_reason], ["waiting_input", "turn_end"]);
});

test("AskUserQuestion is a Question, and the idle_prompt reminder never relabels it Idle", () => {
  const asked = viewAfter([PROMPT(1), ASK(10), ASK_TRANSCRIPT(10)], 11);
  assert.deepEqual([asked.state, asked.wait_reason], ["waiting_input", "question"]);
  const reminded = viewAfter([PROMPT(1), ASK(10), IDLE_PROMPT(70)], 71);
  assert.deepEqual([reminded.state, reminded.wait_reason], ["waiting_input", "question"]);
});

test("a turn end that really ends the turn after a question is Idle (Esc on the question, or Stop)", () => {
  const escaped = viewAfter([PROMPT(1), ASK(10), ESC(20)], 21);
  assert.deepEqual([escaped.state, escaped.wait_reason], ["waiting_input", "turn_end"]);
  const stopped = viewAfter([PROMPT(1), ASK(10), TURN_DURATION(20)], 21);
  assert.deepEqual([stopped.state, stopped.wait_reason], ["waiting_input", "turn_end"]);
});

test("a question from an earlier wait does not carry into the next one", () => {
  const v = viewAfter([PROMPT(1), ASK(10), PROMPT(30), STOP(40), IDLE_PROMPT(100)], 101);
  assert.deepEqual([v.state, v.wait_reason], ["waiting_input", "turn_end"]);
});

test("every state other than waiting_input has no wait reason", () => {
  assert.equal(viewAfter([PROMPT(1)], 2).wait_reason, null);
  assert.equal(viewAfter([], 1).wait_reason, null);
  const approval = viewAfter([PROMPT(1), ["hook", 5, "waiting_approval", "PermissionRequest", null]], 6);
  assert.deepEqual([approval.state, approval.wait_reason], ["waiting_approval", null]);
  const blocked = viewAfter([PROMPT(1), ["hook", 5, "blocked", "StopFailure", "turn"]], 6);
  assert.deepEqual([blocked.state, blocked.wait_reason], ["blocked", null]);
});

test("a wait with no mapped signal reads Idle: a plain-text question at the end of a turn has no distinct signal", () => {
  const v = viewAfter([PROMPT(1), ["hook", 5, "waiting_input", "SomethingUnmapped", null]], 6);
  assert.deepEqual([v.state, v.wait_reason], ["waiting_input", "turn_end"]);
  const noMap = viewAfter([PROMPT(1), ASK(5)], 6, statusPolicy());
  assert.deepEqual([noMap.state, noMap.wait_reason], ["waiting_input", "turn_end"]);
});

test("attention.set reason question is a Question; its other reasons are not", () => {
  const raise = (reason) => ["hook", 5, "waiting_input", null, null, { channel: "ksp:attention.set", detail: { reason } }];
  const v = viewAfter([PROMPT(1), raise("question")], 6);
  assert.deepEqual([v.state, v.wait_reason], ["waiting_input", "question"]);
  const obs = (reason) => makeObservation({ session_id: S, runtime_epoch: 1, source: "hook", channel: "ksp:attention.set", observed_at: at(1), state: "waiting_input", detail: { reason } });
  assert.equal(observationWaitReason(obs("question"), POLICY), "question");
  assert.equal(observationWaitReason(obs("other"), POLICY), null);
});

test("attention.set question labels the view even where the hook source is gated (a generic agent)", () => {
  const gated = { ...POLICY, sources: { ...POLICY.sources, hook: { ...POLICY.sources.hook, enabled: false } } };
  let t = startTracker(S, 1, at(-2));
  t = applyProcessTrigger(t, { kind: "spawn_sent" }, at(-1), { channel: "pty:spawn" }).tracker;
  t = applyProcessTrigger(t, { kind: "host_running" }, at(0), { channel: "host:attached" }).tracker;
  // M20's handler moves the state itself and stores the observation; the tracker then holds both.
  const obs = makeObservation({ session_id: S, runtime_epoch: 1, source: "hook", channel: "ksp:attention.set", observed_at: at(5), state: "waiting_input", detail: { reason: "question" } }, gated);
  t = { ...t, snapshot: { ...t.snapshot, state: "waiting_input" }, origin: { source: "hook", channel: "ksp:attention.set", at: at(5), provider_state: null }, observations: [...t.observations, obs] };
  const v = statusAt(t, at(6), gated).view;
  assert.deepEqual([v.state, v.wait_reason], ["waiting_input", "question"]);
});

test("a gated source's question never labels the view", () => {
  const gated = { ...POLICY, sources: { ...POLICY.sources, hook: { ...POLICY.sources.hook, enabled: false } } };
  const v = viewAfter([["transcript", 1, "running", "user:prompt", null], ASK(10), TURN_DURATION(12)], 13, gated);
  assert.deepEqual([v.state, v.wait_reason], ["waiting_input", "turn_end"]);
});

test("the label never changes the state: the same sequence resolves the same state with or without a map", () => {
  const sequences = [[PROMPT(1), STOP(5)], [PROMPT(1), ASK(5)], [PROMPT(1), ASK(5), ESC(9)], [PROMPT(1), ["hook", 5, "waiting_approval", "PermissionRequest", null]]];
  for (const steps of sequences) {
    const a = statusAt(play(steps, POLICY), at(20), POLICY).view;
    const b = statusAt(play(steps, statusPolicy()), at(20), statusPolicy()).view;
    const { wait_reason: _a, ...restA } = a;
    const { wait_reason: _b, ...restB } = b;
    assert.deepEqual(restA, restB);
  }
});
