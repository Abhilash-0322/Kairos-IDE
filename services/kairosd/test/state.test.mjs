// Spike session records against M1 section 7: receipts for finished intents
// (review B2), so a retried command_id returns the original outcome.
import assert from "node:assert/strict";
import { test } from "node:test";

const { completeIntent, reconcileWithHost, reconcileWithoutHost } = await import(new URL("../dist/state.js", import.meta.url).href);

const record = (overrides = {}) => ({
  session_id: "11111111-1111-4111-8111-111111111111",
  runtime_epoch: 1,
  state: "starting",
  argv: ["/bin/cat"],
  cwd: "/tmp",
  cols: 80,
  rows: 24,
  env_names: ["PATH"],
  task_id: "t",
  agent_id: "a",
  resume_argv: null,
  receipts: {},
  intent: { kind: "create", command_id: "cmd-1", runtime_epoch: 1 },
  remediation: null,
  ...overrides,
});

test("M1 section 7 row 13: adopting an open create intent writes the receipt a retry returns", () => {
  const r = record();
  const file = { version: 1, sessions: [r] };
  reconcileWithHost(file, [{ session_id: r.session_id, runtime_epoch: 1, state: "running", lease_gen: 1, exit: null }]);
  assert.equal(r.intent, null);
  assert.equal(r.state, "running");
  assert.deepEqual(r.receipts["cmd-1"], { type: "session.create", result: { session_id: r.session_id, runtime_epoch: 1, created: true } });
});

test("M1 section 7 row 14: an intent the host never saw fails with a failure receipt, never a retry", () => {
  const r = record();
  reconcileWithoutHost({ version: 1, sessions: [r] });
  assert.equal(r.state, "failed");
  assert.equal(r.intent, null);
  assert.equal(r.receipts["cmd-1"].result, null);
  assert.equal(r.receipts["cmd-1"].error.code, "E_SPAWN_FAILED");
});

test("completeIntent does nothing without an open intent", () => {
  const r = record({ intent: null, state: "running" });
  completeIntent(r, { ok: false, error: { code: "E_X", message: "x", retryable: false }, remediation: "x" });
  assert.equal(r.state, "running");
  assert.deepEqual(r.receipts, {});
});

test("M5 section 5.2 input_hash: key order does not matter, command_id is left out, and any other change shows", async () => {
  const { inputHash, canonicalJson } = await import(new URL("../dist/state.js", import.meta.url).href);
  assert.equal(canonicalJson({ b: 1, a: { d: [2, { y: 1, x: 2 }], c: null } }), '{"a":{"c":null,"d":[2,{"x":2,"y":1}]},"b":1}');
  const body = { command_id: "c-1", session_id: "s", runtime_epoch: 1, grace_ms: 200 };
  assert.equal(inputHash(body), inputHash({ grace_ms: 200, runtime_epoch: 1, session_id: "s", command_id: "c-2" }));
  assert.notEqual(inputHash(body), inputHash({ ...body, grace_ms: 201 }));
  assert.match(inputHash(body), /^[0-9a-f]{64}$/);
});
