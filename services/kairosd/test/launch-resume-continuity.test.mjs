// KAI-159 lane 1: session.resume continues the agent's own provider conversation. Claude resumes the
// newest conversation its own Kairos hooks reported (a /clear moves it), Kimi its bound session, and
// a session recorded before review verified resume by id still resumes by id. No resume replays a
// prompt or a conversation picker from the launch's argv. Real journal, real temp Git repository,
// controlled host port.
import assert from "node:assert/strict";
import { test } from "node:test";
import { claudeAdapter, kimiAdapter, loadManifest } from "@kairos/providers";
import { uuidv7 } from "@kairos/storage";
import { createBody, fakeHost, makePipeline, makeRepo, openLaunchStore, scratch, seedRepo } from "./launch-helpers.mjs";

const manifest = loadManifest();
const CLAUDE_ENTRY = manifest.find((e) => e.provider === "claude");
const KIMI_ENTRY = manifest.find((e) => e.provider === "kimi" && e.version_range === ">=2.9.0 <2.10.0");
const relaunchOnly = (entry) => {
  const old = structuredClone(entry);
  old.resume.by = { value: "relaunch", state: "verified-local", source: "recorded before KAI-159" };
  return old;
};

/** A binding with a fixed probe result; `entry.now` switches what the next launch records. */
function binding(adapter, entry, binary, version) {
  const state = { now: entry };
  return { state, binding: { adapter, async prepare(input) {
    return { entry: state.now, version, request: { binary, runtime_version: version, ...(Array.isArray(input.options.argv) ? { argv: input.options.argv } : {}) } };
  } } };
}

async function fixture(t, provider, adapter, entry, binary, version) {
  const store = await openLaunchStore(); t.after(() => store.close());
  const files = scratch("kairos-resume-continuity-"); t.after(files.cleanup);
  const seeded = await seedRepo(store, makeRepo(files.dir));
  const host = fakeHost();
  const made = binding(adapter, entry, binary, version);
  const { pipeline } = makePipeline(store, { host, providers: { [provider]: made.binding } });
  return { store, host, pipeline, seeded, state: made.state };
}

const lose = async (f, created, epoch) => {
  await f.store.apply("session.trigger", { session_id: created.session_id, runtime_epoch: epoch, trigger: { kind: "host_lost" } });
  f.host.running.clear();
};

let observedAt = 1_000;
async function hookObservation(store, agentId, epoch, sessionId, detail, channel = "claude:hook:SessionStart") {
  observedAt += 1_000;
  const payload = { session_id: sessionId, runtime_epoch: epoch, source: "hook", channel, observed_at: observedAt, received_at: observedAt, state: null, provider_state: "SessionStart", detail };
  await store.sql("INSERT INTO observations (id, agent_id, source, observed_at, expires_at, payload_json) VALUES (?, ?, 'hook', ?, NULL, ?)", uuidv7(), agentId, observedAt, JSON.stringify(payload));
}

test("Claude resume runs --resume with the latest conversation its own hooks reported, never a prompt or the launch's old --resume", async (t) => {
  const BIN = "/Users/x/.local/bin/claude";
  const f = await fixture(t, "claude", claudeAdapter, relaunchOnly(CLAUDE_ENTRY), BIN, "2.1.337");
  const OLD = "0c72ad8a-f390-4c05-8505-861310b777d3";
  const argv = ["--model", "claude-opus-5-5", "--resume", OLD, "Kairos was drained at 2 a.m.; continue."];
  const created = await f.pipeline.create(createBody(f.seeded, { provider: "claude", provider_options: { argv, start_args: ["first prompt"] } }), "desktop");
  assert.equal(f.host.spawns[0].argv.at(-1), "first prompt");
  const FIRST = "11111111-1111-4111-8111-111111111111";
  const CLEARED = "22222222-2222-4222-8222-222222222222";
  const SUBAGENT = "33333333-3333-4333-8333-333333333333";
  await f.store.run("agent.bind_provider_identity", { agent_id: created.agent_id, provider_session_id: FIRST });
  await hookObservation(f.store, created.agent_id, 1, created.session_id, { provider_session_id: FIRST, source: "startup" });
  await hookObservation(f.store, created.agent_id, 1, created.session_id, { provider_session_id: CLEARED, source: "clear", conversation_changed: true });
  await hookObservation(f.store, created.agent_id, 1, created.session_id, { provider_session_id: SUBAGENT, subagent: true }, "claude:hook:PreToolUse");
  await lose(f, created, 1);
  // The launch recorded the pre-review entry (resume.by relaunch); the reviewed facts for its range now apply.
  f.state.now = CLAUDE_ENTRY;
  const resumed = await f.pipeline.resume({ command_id: uuidv7(), session_id: created.session_id }, "desktop");
  assert.equal(resumed.runtime_epoch, 2);
  const spawned = f.host.spawns[1].argv;
  assert.deepEqual(spawned.slice(0, 3), [BIN, "--resume", CLEARED], spawned.join(" "));
  assert.ok(!spawned.includes(OLD) && !spawned.includes("first prompt") && !spawned.some((a) => a.startsWith("Kairos was drained")), spawned.join(" "));
  assert.deepEqual(spawned.slice(-2), ["--model", "claude-opus-5-5"]);
  const [op] = await f.store.all("SELECT recovery_payload FROM operations WHERE kind = 'session.resume'");
  assert.equal(JSON.parse(op.recovery_payload).provider_session_id, CLEARED);
  assert.equal(JSON.parse(op.recovery_payload).resume_mode, "conversation_id");
  const agent = await f.store.query("agent.get", { agent_id: created.agent_id });
  assert.equal(agent.provider_session_id, FIRST, "the agent's identity stays set once (M8 section 3.4)");
  // No hook report: the bound conversation.
  await lose(f, created, 2);
  await f.store.sql("DELETE FROM observations");
  await f.pipeline.resume({ command_id: uuidv7(), session_id: created.session_id }, "desktop");
  assert.deepEqual(f.host.spawns[2].argv.slice(0, 3), [BIN, "--resume", FIRST]);
});

test("Kimi resume runs --session with the bound id, and an unbound Kimi agent is refused before any spawn", async (t) => {
  const BIN = "/Users/x/.kimi-code/bin/kimi";
  const f = await fixture(t, "kimi", kimiAdapter, relaunchOnly(KIMI_ENTRY), BIN, "2.9.0");
  const created = await f.pipeline.create(createBody(f.seeded, { provider: "kimi", provider_options: { argv: ["--session", "session_00000000-0000-4000-8000-000000000000", "-m", "kimi-code/k3"] } }), "desktop");
  await lose(f, created, 1);
  f.state.now = KIMI_ENTRY;
  const refused = await f.pipeline.resume({ command_id: uuidv7(), session_id: created.session_id }, "desktop").then(() => null, (e) => e);
  assert.equal(refused?.error?.code, "E_RESUME_NOT_AVAILABLE", "no bound session: nothing to continue");
  assert.equal(f.host.spawns.length, 1);
  const SESSION = "session_5faeebce-a084-425c-97f2-7c04b99e988f";
  await f.store.run("agent.bind_provider_identity", { agent_id: created.agent_id, provider_session_id: SESSION });
  await f.pipeline.resume({ command_id: uuidv7(), session_id: created.session_id }, "desktop");
  assert.deepEqual(f.host.spawns[1].argv, [BIN, "--session", SESSION, "-m", "kimi-code/k3"]);
});
