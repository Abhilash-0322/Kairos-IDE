// The Kimi wire-log transcript source (KAI-105), suite `provider-adapters`. Record shapes are the
// ones kimi 2.8.1 wrote in the 2026-11-30 live probe, with every text field replaced.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { classifyKimiRecord, createKimiWireReader, kimiAdapter, kimiWirePath, locateKimiWire, loadManifest, parseKimiWireLine } from "@kairos/providers";

const kimi28 = loadManifest().find((e) => e.provider === "kimi" && e.version_range === ">=2.8.1 <2.9.0");
const BINDING = { session_id: "0193a0c0-0000-7000-8000-0000000000aa", runtime_epoch: 1 };
const T0 = 1_796_077_736_536;
const SID = "session_9452d486-409a-40c0-ab13-3c8db4428ead";
const SECRET = "do-not-keep-this-text";

const rec = {
  metadata: { type: "metadata", protocol_version: "1.5", created_at: T0, min_protocol_version: "1.5" },
  prompt: { type: "turn.prompt", agentId: "main", input: [{ type: "text", text: SECRET }], origin: { kind: "user" }, promptId: "p1", trigger: "normal", turnId: 3, time: T0 + 10 },
  step: { type: "context.append_loop_event", agentId: "main", event: { type: "step.begin", step: 1 }, time: T0 + 20 },
  chunk: { type: "context.append_loop_event", agentId: "main", event: { type: "content.part", text: SECRET }, time: T0 + 21 },
  toolCall: { type: "context.append_loop_event", agentId: "main", event: { type: "tool.call", input: { command: SECRET } }, time: T0 + 22 },
  approval: { type: "interaction.request", agentId: "main", id: "ix-1", kind: "approval", toolCallId: "tc-1", request: { toolName: "Bash", action: `Running: ${SECRET}`, display: { command: SECRET } }, time: T0 + 30 },
  question: { type: "interaction.request", agentId: "main", id: "ix-2", kind: "question", request: { questions: [SECRET] }, time: T0 + 31 },
  resolved: { type: "interaction.resolved", agentId: "main", id: "ix-1", response: { decision: "approved", feedback: SECRET }, time: T0 + 40 },
  cancel: { type: "turn.cancel", agentId: "main", reason: "user_cancelled", time: T0 + 45 },
  ended: (reason) => ({ type: "turn.ended", agentId: "main", continuation: false, durationMs: 9, modelSteps: 2, reason, turnId: 3, time: T0 + 50 }),
  subagent: { type: "interaction.request", agentId: "agent-0", id: "ix-9", kind: "approval", time: T0 + 60 },
  subagentStep: { type: "context.append_loop_event", agentId: "agent-0", event: { type: "step.begin" }, time: T0 + 61 },
  subagentEnd: { type: "turn.ended", agentId: "agent-0", reason: "completed", time: T0 + 62 },
};
const line = (r) => JSON.stringify(r);

test("the 2.8 manifest maps every classified kind to an M8 section 6.1 state", () => {
  const source = kimi28.status_sources.find((s) => s.kind === "transcript");
  assert.equal(source.available.state, "verified-local");
  assert.deepEqual(source.maps_to_runtime_states.value, {
    "turn.prompt": "running",
    "loop.step.begin": "running",
    "interaction.resolved": "running",
    "interaction.request.approval": "waiting_approval",
    "interaction.request.question": "waiting_input",
    "interaction.request.user_tool": "waiting_input",
    "turn.ended.completed": "waiting_input",
    "turn.ended.cancelled": "waiting_input",
    "turn.ended.blocked": "waiting_input",
    "turn.ended.failed": "blocked",
  });
  assert.equal(kimi28.hooks.kairos_policy.value, "none");
  assert.equal(kimi28.identity.id_in_child_env.value, "KIMI_CODE_SESSION_ID");
});

test("records classify by type, loop event, interaction kind, and turn-end reason; a subagent counts only for its waits", () => {
  assert.equal(classifyKimiRecord(rec.prompt), "turn.prompt");
  assert.equal(classifyKimiRecord(rec.step), "loop.step.begin");
  assert.equal(classifyKimiRecord(rec.approval), "interaction.request.approval");
  assert.equal(classifyKimiRecord(rec.question), "interaction.request.question");
  assert.equal(classifyKimiRecord({ ...rec.question, kind: "user_tool" }), "interaction.request.user_tool");
  assert.equal(classifyKimiRecord(rec.resolved), "interaction.resolved");
  for (const reason of ["completed", "cancelled", "blocked", "failed"]) assert.equal(classifyKimiRecord(rec.ended(reason)), `turn.ended.${reason}`);
  assert.equal(classifyKimiRecord(rec.subagent), "interaction.request.approval", "a subagent's approval waits on the user too");
  assert.equal(classifyKimiRecord({ ...rec.resolved, agentId: "agent-12" }), "interaction.resolved");
  for (const r of [rec.metadata, rec.chunk, rec.toolCall, rec.cancel, rec.subagentStep, rec.subagentEnd, { ...rec.subagent, agentId: "other" }, rec.ended("unknown"), { ...rec.approval, kind: "other" }, { ...rec.prompt, agentId: undefined }]) {
    assert.equal(classifyKimiRecord(r), null, JSON.stringify(r).slice(0, 80));
  }
});

test("a parsed line keeps only kinds, ids, and times, never text, and marks turn ends", () => {
  const now = T0 + 100;
  const approval = parseKimiWireLine(line(rec.approval), BINDING, kimi28, now).observation;
  assert.equal(approval.source, "transcript");
  assert.equal(approval.state, "waiting_approval");
  assert.equal(approval.provider_state, "interaction.request.approval");
  assert.equal(approval.channel, "kimi:wire:interaction.request.approval");
  assert.equal(approval.observed_at, T0 + 30);
  assert.equal(approval.received_at, now);
  assert.equal(approval.expires_at, null, "waiting states never expire by time (section 8.2)");
  assert.deepEqual(approval.detail, { interaction_id: "ix-1" });
  const running = parseKimiWireLine(line(rec.prompt), BINDING, kimi28, now).observation;
  assert.equal(running.state, "running");
  assert.equal(running.expires_at, T0 + 10 + 300_000, "transcript running expires 300 s after the record (section 8.2)");
  assert.deepEqual(running.detail, { turn_id: 3 });
  const end = parseKimiWireLine(line(rec.ended("cancelled")), BINDING, kimi28, now).observation;
  assert.equal(end.state, "waiting_input");
  assert.equal(end.ends, "turn");
  assert.equal(parseKimiWireLine(line(rec.ended("failed")), BINDING, kimi28, now).observation.state, "blocked");
  const sub = parseKimiWireLine(line(rec.subagent), BINDING, kimi28, now).observation;
  assert.equal(sub.state, "waiting_approval");
  assert.equal(sub.channel, "kimi:wire:subagent:interaction.request.approval");
  assert.deepEqual(sub.detail, { interaction_id: "ix-9", agent: "agent-0" });
  for (const r of Object.values(rec)) {
    if (typeof r === "function") continue;
    const parsed = parseKimiWireLine(line(r), BINDING, kimi28, now);
    assert.ok(!JSON.stringify(parsed).includes(SECRET), `text leaked from ${r.type}`);
  }
});

test("a record from the future is clamped to receipt; history before notBefore and bad lines record nothing", () => {
  assert.equal(parseKimiWireLine(line(rec.step), BINDING, kimi28, T0).observation.observed_at, T0);
  assert.equal(parseKimiWireLine(line(rec.step), BINDING, kimi28, T0 + 100, { notBefore: T0 + 21 }).observation, null);
  assert.equal(parseKimiWireLine("", BINDING, kimi28, T0).problem, null);
  assert.equal(parseKimiWireLine("{not json", BINDING, kimi28, T0).problem, "not JSON");
  assert.equal(parseKimiWireLine("[1]", BINDING, kimi28, T0).problem, "not an object");
  assert.match(parseKimiWireLine(line({ ...rec.step, time: "soon" }), BINDING, kimi28, T0).problem, /has no time/);
});

test("an unverified entry maps nothing: the observation keeps its raw kind and proposes no state (rule 6)", () => {
  const kimi27 = loadManifest().find((e) => e.provider === "kimi" && e.version_range === ">=2.7.2 <2.8.0");
  const obs = parseKimiWireLine(line(rec.approval), BINDING, kimi27, T0 + 100).observation;
  assert.equal(obs.state, null);
  assert.equal(obs.provider_state, "interaction.request.approval");
});

function kimiHome() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "kimi-home-")));
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "kimi-wt-")));
  return { home, cwd, done: () => { rmSync(home, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true }); } };
}
function session(home, workDir, id, createdAt, workspace = "wd_x_abc123") {
  const sessionDir = join(home, "sessions", workspace, id);
  mkdirSync(join(sessionDir, "agents", "main"), { recursive: true });
  writeFileSync(kimiWirePath(sessionDir), `${line({ ...rec.metadata, created_at: createdAt })}\n`);
  appendFileSync(join(home, "session_index.jsonl"), `${line({ sessionId: id, sessionDir, workDir })}\n`);
  return sessionDir;
}

test("the reader tails the log across polls and keeps a partial last line for the next poll", (t) => {
  const { home, cwd, done } = kimiHome();
  t.after(done);
  const dir = session(home, cwd, SID, T0);
  const path = kimiWirePath(dir);
  const reader = createKimiWireReader(path, BINDING, kimi28);
  assert.deepEqual(reader.poll(T0 + 1).observations, []);
  appendFileSync(path, `${line(rec.prompt)}\n${line(rec.chunk)}\n${line(rec.approval).slice(0, 25)}`);
  assert.deepEqual(reader.poll(T0 + 35).observations.map((o) => o.provider_state), ["turn.prompt"]);
  appendFileSync(path, `${line(rec.approval).slice(25)}\n${line(rec.resolved)}\n${line(rec.ended("completed"))}\n`);
  assert.deepEqual(reader.poll(T0 + 60).observations.map((o) => o.state), ["waiting_approval", "running", "waiting_input"]);
  assert.deepEqual(reader.poll(T0 + 61), { observations: [], identity: null, problems: [] });
  // A subagent's log appears beside the main one; only its approval and its answer count.
  const subLog = join(dir, "agents", "agent-0", "wire.jsonl");
  mkdirSync(join(dir, "agents", "agent-0"));
  writeFileSync(subLog, `${line(rec.subagentStep)}\n${line(rec.subagent)}\n`);
  appendFileSync(path, `${line({ ...rec.step, time: T0 + 70 })}\n`);
  assert.deepEqual(reader.poll(T0 + 80).observations.map((o) => [o.channel, o.observed_at]), [
    ["kimi:wire:subagent:interaction.request.approval", T0 + 60],
    ["kimi:wire:loop.step.begin", T0 + 70],
  ], "observations come back in time order across logs");
  appendFileSync(subLog, `${line({ ...rec.resolved, agentId: "agent-0", time: T0 + 90 })}\n${line(rec.subagentEnd)}\n`);
  assert.deepEqual(reader.poll(T0 + 95).observations.map((o) => o.state), ["running"]);
  const missing = createKimiWireReader(join(home, "nope.jsonl"), BINDING, kimi28);
  assert.deepEqual(missing.poll(T0), { observations: [], identity: null, problems: [] }, "a log not written yet is not a problem");
});

test("locate finds exactly one session of this worktree created since the spawn, through the index", (t) => {
  const { home, cwd, done } = kimiHome();
  t.after(done);
  const ctx = { cwd, provider_home: home, spawned_at: T0, provider_session_id: null };
  assert.deepEqual(locateKimiWire(ctx), { ok: false, reason: "no Kimi session index yet" });
  session(home, cwd, "session_00000000-0000-4000-8000-000000000001", T0 - 60_000); // an older conversation here
  session(home, "/somewhere/else", "session_00000000-0000-4000-8000-000000000002", T0 + 5);
  assert.equal(locateKimiWire(ctx).ok, false);
  const dir = session(home, cwd, SID, T0 + 900, "wd_work2_d4a43cc222be");
  assert.deepEqual(locateKimiWire(ctx), { ok: true, path: kimiWirePath(dir), provider_session_id: SID });
  assert.deepEqual(locateKimiWire({ ...ctx, provider_session_id: SID }).ok, true);
  assert.equal(locateKimiWire({ ...ctx, provider_session_id: "session_00000000-0000-4000-8000-000000000003" }).ok, false);
  session(home, cwd, "session_00000000-0000-4000-8000-000000000004", T0 + 1_000);
  assert.match(locateKimiWire(ctx).reason, /2 Kimi sessions match/);
  appendFileSync(join(home, "session_index.jsonl"), `${line({ sessionId: "session_00000000-0000-4000-8000-000000000004", deleted: true })}\n`);
  assert.equal(locateKimiWire(ctx).ok, true, "a deleted session no longer competes");
});

test("locate refuses a session folder outside the Kimi home", (t) => {
  const { home, cwd, done } = kimiHome();
  t.after(done);
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "kimi-outside-")));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  mkdirSync(join(outside, "agents", "main"), { recursive: true });
  writeFileSync(kimiWirePath(outside), `${line(rec.metadata)}\n`);
  writeFileSync(join(home, "session_index.jsonl"), `${line({ sessionId: SID, sessionDir: outside, workDir: cwd })}\n`);
  assert.equal(locateKimiWire({ cwd, provider_home: home, spawned_at: T0, provider_session_id: null }).ok, false);
});

test("the adapter's source watches the home until the session exists, then the session's agents folder with subfolders", (t) => {
  const { home, cwd, done } = kimiHome();
  t.after(done);
  const source = kimiAdapter.transcriptSource(kimi28);
  const ctx = { binding: BINDING, cwd, provider_home: home, spawned_at: T0, now: T0, provider_session_id: null };
  assert.equal(source.watchDir(ctx), home);
  const dir = session(home, cwd, SID, T0 + 10);
  assert.equal(source.watchDir(ctx), join(dir, "agents"));
  assert.equal(source.watchRecursive, true);
  const found = source.locate(ctx);
  const reader = source.open(found.path, { ...ctx, provider_session_id: found.provider_session_id });
  appendFileSync(found.path, `${line(rec.prompt)}\n`);
  const polled = reader.poll(T0 + 20);
  assert.equal(polled.identity, SID);
  assert.deepEqual(polled.observations.map((o) => o.state), ["running"]);
});

test("explicitly resumed logs keep their bound identity, cwd and current-runtime event boundary", (t) => {
  const { home, cwd, done } = kimiHome(); t.after(done);
  const dir = session(home, cwd, SID, T0 - 60_000);
  const ctx = { binding: BINDING, cwd, provider_home: home, spawned_at: T0, now: T0 + 100, provider_session_id: SID };
  assert.equal(locateKimiWire(ctx).ok, false, "a known identity alone cannot adopt history");
  assert.equal(locateKimiWire({ ...ctx, resumed_provider_session_id: "session_00000000-0000-4000-8000-000000000002" }).ok, false);
  const resumed = { ...ctx, resumed_provider_session_id: SID };
  assert.equal(locateKimiWire(resumed).ok, true);
  assert.equal(locateKimiWire({ ...resumed, cwd: "/somewhere/else" }).ok, false);
  const path = kimiWirePath(dir);
  appendFileSync(path, `${line({ ...rec.ended("completed"), time: T0 - 30_000 })}\n${line(rec.approval)}\n`);
  const entry = kimiAdapter.entries.find((e) => e.version_range === ">=2.9.0 <2.10.0");
  const result = kimiAdapter.transcriptSource(entry).open(path, resumed).poll(T0 + 100);
  assert.deepEqual(result.observations.map((o) => o.provider_state), ["interaction.request.approval"], "old turn ends cannot complete a newer generation");
});
