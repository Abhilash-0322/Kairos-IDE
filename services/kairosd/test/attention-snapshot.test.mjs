// Identity snapshots exercise the real reader/writer workers, shared resolver and formatter.
import assert from "node:assert/strict";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { evaluateCompletion, formatStatus } from "@kairos/domain";
import { ksp } from "@kairos/ksp";
import { codexAdapter } from "@kairos/providers";
import { STORAGE_CODES } from "@kairos/storage";
import { openIdentityStore, seed, toRunning, trigger } from "./identity-helpers.mjs";
import { storageIdentity } from "../dist/identity/index.js";
import { HandlerRegistry } from "../dist/ksp/handlers.js";
import { registerIdentity, storageIdentitySource } from "../dist/ksp/identity.js";
import { HookObservationSink } from "../dist/ksp/observations.js";

const ENTRY = codexAdapter.entries.find((e) => e.version_range === ">=0.165.0 <0.166.0");
const THREAD = "0193a3c4-0000-7000-8000-00000000c0de";
let store;
let task;
let now = Date.now();
before(async () => { store = await openIdentityStore(); ({ task } = await seed(store)); });
after(async () => store?.close());
const sinkFor = () => new HookObservationSink({ storage: store.storage, codes: STORAGE_CODES, now: () => now });
async function running() {
  const s = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "codex" });
  await toRunning(store, s);
  now = Date.now();
  return { s, key: { session_id: s.session_id, runtime_epoch: s.runtime_epoch }, binding: { kind: "hook", ...s } };
}
const report = (sink, r, event) => sink.report(r.binding, { kind: "observation", ...r.key, observation: { hook_event_name: event, session_id: THREAD, turn_id: "turn-1", kairos_observed_at: now } });
function reads(sink) {
  const handlers = new HandlerRegistry();
  registerIdentity(handlers, async () => storageIdentitySource(storageIdentity(store.storage), STORAGE_CODES, (id) => sink.snapshot(id)), () => null);
  return async (type, body) => {
    const result = await handlers.get(type).handler({ role: "cli", binding: null }, body);
    assert.equal(new ksp.KspRegistry().validateBody(type, "response", result), null);
    return result;
  };
}

test("unknown generation stays process-only; identity snapshots expose no fabricated activity or attention", async () => {
  const sink = sinkFor();
  const r = await running();
  assert.equal((await report(sink, r, "Stop")).effect, "ignored");
  const { agent } = await reads(sink)("agent.get", { agent_id: r.s.agent_id });
  assert.equal(agent.status.state, "running");
  assert.equal(agent.status.source, "process");
  assert.equal(agent.status.activity, "unknown");
  assert.deepEqual(agent.attention, []);
  assert.equal(agent.latest_completion, null);
});

test("task and agent snapshots carry the same resolved hook status and one open record; formatter shows source and age", async () => {
  const sink = sinkFor();
  const r = await running();
  sink.launch(r.key, ENTRY);
  assert.equal((await report(sink, r, "Stop")).effect, "transition");
  const read = reads(sink);
  const { agent } = await read("agent.get", { agent_id: r.s.agent_id });
  const taskView = (await read("task.get", { task_id: task.task_id })).task;
  assert.deepEqual(taskView.agents.find((a) => a.agent_id === agent.agent_id), agent);
  assert.equal(agent.status.state, "waiting_input");
  assert.equal(agent.status.source, "hook");
  assert.equal(agent.attention.length, 1);
  assert.ok(taskView.attention.some((a) => a.attention_id === agent.attention[0].attention_id));
  // KAI-105: a Stop is a finished turn: wait reason turn_end, rendered idle, and the record says so.
  assert.equal(agent.status.wait_reason, "turn_end");
  assert.equal(agent.attention[0].summary, "Idle, ready for the next prompt");
  assert.match(formatStatus(agent.status, now), /idle · hook · 0 s/);
  now += 121_000;
  assert.equal((await sink.snapshot(agent.agent_id)).status.corroboration, "unverified");
});

test("restart rehydrates the committed status and observations; older hooks cannot overwrite the newer state", async () => {
  let sink = sinkFor();
  const r = await running();
  sink.launch(r.key, ENTRY);
  await report(sink, r, "Stop");
  now += 1_000;
  assert.equal((await report(sink, r, "Stop")).effect, "refresh");
  const beforeRestart = await sink.snapshot(r.s.agent_id);
  const dir = store.dir;
  await store.close({ keep: true });
  store = await openIdentityStore({ supportDir: dir });
  sink = sinkFor();
  sink.launch(r.key, ENTRY);
  assert.deepEqual(await sink.snapshot(r.s.agent_id), beforeRestart);
  now -= 500;
  assert.equal((await report(sink, r, "PreToolUse")).effect, "ignored");
  now += 500;
  assert.equal((await sink.snapshot(r.s.agent_id)).status.state, "waiting_input");
});

test("split launch warnings lower shared health; repeated registration and restart cannot restore unavailable hooks", async () => {
  const sink = sinkFor();
  const r = await running();
  sink.launch(r.key, ENTRY);
  sink.launchOutput(r.key, "Codex is ignoring 1 unrecognized configuration setting.\n session-flags: `hooks.st");
  const unavailable = sink.launchOutput(r.key, "ate` is ignored.");
  assert.equal(unavailable.health, "unavailable");
  sink.launch(r.key, ENTRY);
  assert.equal(sink.health(r.key).health, "unavailable");
  assert.equal((await report(sink, r, "Stop")).effect, "ignored");
  const restarted = sinkFor();
  restarted.launch(r.key, ENTRY, unavailable);
  assert.equal((await report(restarted, r, "Stop")).effect, "ignored");
  assert.equal((await restarted.snapshot(r.s.agent_id)).status.source, "process");
  assert.deepEqual((await restarted.snapshot(r.s.agent_id)).attention, []);
});

test("expired unsupported state renders stale; completion claim and verified evidence remain separate", async () => {
  const sink = sinkFor();
  const r = await running();
  sink.launch(r.key, ENTRY);
  await trigger(store, r.s, { kind: "status", to: "waiting_input", source: "hook" }, { channel: "fixture:lost-observation" });
  assert.equal((await sink.snapshot(r.s.agent_id)).status.stale, true);
  await trigger(store, r.s, { kind: "activity", source: "hook" });
  const claim = { ...r.key, claimed_outcome: "claimed result", validation_artifacts: [], remaining_risks: [] };
  await store.run("agent.report_completion", { ...claim, evaluation: evaluateCompletion(claim, { workspace: store.dir, task: store.dir }) });
  let snap = await sink.snapshot(r.s.agent_id);
  assert.equal(snap.status.state, "running");
  assert.equal(snap.status.completion.verified, false);
  assert.match(formatStatus(snap.status, now, snap.latest_completion), /claimed, not verified: claimed result/);
  assert.equal(snap.attention.filter((a) => a.kind === "completed").length, 0);
  writeFileSync(join(store.dir, "result.txt"), "verified result");
  const valid = { ...claim, validation_artifacts: [{ path: "result.txt" }] };
  await store.run("agent.report_completion", { ...valid, evaluation: evaluateCompletion(valid, { workspace: store.dir, task: store.dir }) });
  snap = await sink.snapshot(r.s.agent_id);
  assert.equal(snap.status.state, "completed");
  assert.equal(snap.status.completion.verified, true);
  assert.equal(snap.attention.filter((a) => a.kind === "completed").length, 1);
  const evidencePath = realpathSync(join(store.dir, "result.txt"));
  assert.equal(snap.latest_completion.validation_artifacts[0].path, evidencePath);
  assert.ok(formatStatus(snap.status, now, snap.latest_completion).endsWith(`${valid.claimed_outcome} · evidence: ${evidencePath}`));
  const completedSince = snap.status.since;
  const old = now - 1_000;
  const delayed = await sink.report(r.binding, { kind: "observation", ...r.key, observation: { hook_event_name: "PreToolUse", session_id: THREAD, tool_name: "shell", kairos_observed_at: old } });
  assert.equal(delayed.effect, "ignored", "an older activity hook cannot undo an accepted completion");
  assert.equal((await sink.snapshot(r.s.agent_id)).status.state, "completed");
  await trigger(store, r.s, { kind: "exit", reason: "exited" });
  const ended = (await reads(sink)("agent.get", { agent_id: r.s.agent_id })).agent;
  assert.equal(ended.runtime, null);
  assert.deepEqual(ended.status_runtime, { ...r.key, runtime_id: r.s.runtime_id });
  assert.equal(ended.status.state, "completed");
  assert.equal(ended.status.since, completedSince, "process exit preserves when the completed state became effective");
  await store.apply("agent.bind_provider_identity", { agent_id: r.s.agent_id, provider_session_id: THREAD });
  const resumed = await store.run("session.resume", { session_id: r.s.session_id, resume: "supported" });
  sink.launch({ session_id: resumed.session_id, runtime_epoch: resumed.runtime_epoch }, ENTRY);
  const next = await sink.snapshot(r.s.agent_id);
  assert.equal(next.status_runtime.runtime_epoch, r.s.runtime_epoch + 1);
  assert.equal(next.status.completion, null);
  assert.equal(next.latest_completion, null);
  assert.deepEqual(next.attention, []);
});
