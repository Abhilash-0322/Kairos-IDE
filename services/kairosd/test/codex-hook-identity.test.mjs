// KAI-159 lane 1: a Codex agent binds its thread from its own SessionStart hook, so a Codex runtime
// whose rollout was never located (KAI-157) still resumes by id. Real M5 storage, the real Codex
// adapter and manifest, the real hook sink.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { loadManifest } from "@kairos/providers";
import { STORAGE_CODES, uuidv7 } from "@kairos/storage";
import { openIdentityStore, seed, toRunning } from "./identity-helpers.mjs";

const { HookObservationSink } = await import(new URL("../dist/ksp/observations.js", import.meta.url).href);
const ENTRY = loadManifest().find((e) => e.provider === "codex");

let store;
let task;
before(async () => {
  store = await openIdentityStore();
  ({ task } = await seed(store));
});
after(async () => store?.close());

async function running() {
  const s = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "codex" });
  await toRunning(store, s);
  const binding = { kind: "hook", task_id: s.task_id, agent_id: s.agent_id, session_id: s.session_id, runtime_epoch: s.runtime_epoch };
  return { s, binding, key: { session_id: s.session_id, runtime_epoch: s.runtime_epoch } };
}
const hook = (s, event, thread, extra = {}) => ({ kind: "observation", session_id: s.session_id, runtime_epoch: s.runtime_epoch,
  observation: { hook_event_name: event, session_id: thread, kairos_observed_at: Date.now(), ...extra } });
const conversationOf = async (s) => (await store.all("SELECT provider_session_id FROM agents WHERE id = ?", s.agent_id))[0].provider_session_id;

test("the main agent's first Codex SessionStart binds its thread; a subagent's or a later one never does", async () => {
  const sink = new HookObservationSink({ storage: store.storage, codes: STORAGE_CODES });
  const { s, binding, key } = await running();
  sink.launch(key, ENTRY);
  const SUB = uuidv7();
  await sink.report(binding, hook(s, "SessionStart", SUB, { source: "startup", agent_id: "sub-1" }));
  assert.equal(await conversationOf(s), null, "a subagent's thread never binds the parent");
  const THREAD = uuidv7();
  await sink.report(binding, hook(s, "UserPromptSubmit", THREAD, { turn_id: uuidv7() }));
  assert.equal(await conversationOf(s), null, "only SessionStart binds");
  await sink.report(binding, hook(s, "SessionStart", THREAD, { source: "startup" }));
  assert.equal(await conversationOf(s), THREAD, "the first main SessionStart binds the thread");
  const [row] = await store.all("SELECT count(*) AS n FROM events WHERE type = 'agent.identity_bound' AND aggregate_id = ?", s.agent_id);
  assert.equal(row.n, 1);
  // Set once: the adapter refuses another thread for this agent, and nothing rebinds.
  await assert.rejects(sink.report(binding, hook(s, "SessionStart", uuidv7(), { source: "startup" })), (e) => e?.error?.code === "E_INVALID_ARGUMENT");
  assert.equal(await conversationOf(s), THREAD);
});
