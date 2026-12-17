// KAI-088 decision D1 at the hook sink: kairosd peels the hook client's `user_prompt` off a
// UserPromptSubmit observation before the Codex adapter normalizes it, so the observations table
// never holds prompt text, and hands the typed text to the `userPrompt` port after the observation
// commits. Other events, rejected payloads, and refused tokens hand over nothing; a throwing port
// never fails the report. Real M5 storage and the real Codex adapter.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { codexAdapter } from "@kairos/providers";
import { STORAGE_CODES } from "@kairos/storage";
import { openIdentityStore, seed, toRunning } from "./identity-helpers.mjs";

const { KspFailure } = await import(new URL("../dist/ksp/handlers.js", import.meta.url).href);
const { HookObservationSink, peelUserPrompt } = await import(new URL("../dist/ksp/observations.js", import.meta.url).href);

const ENTRY = codexAdapter.entries.find((e) => e.version_range === ">=0.165.0 <0.166.0");
const THREAD = "0193a3c4-0000-7000-8000-00000000c0de";
const TYPED = "This task ships behind the beta flag until the maintainer signs off.";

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

const body = (s, event, extra = {}) => ({
  kind: "observation",
  session_id: s.session_id,
  runtime_epoch: s.runtime_epoch,
  observation: { hook_event_name: event, session_id: THREAD, turn_id: "turn-1", kairos_observed_at: Date.now(), ...extra },
});
const stored = async (s) => JSON.stringify(await store.all("SELECT * FROM observations WHERE agent_id = ?", s.agent_id));

test("peelUserPrompt removes both fields and keeps the prompt only for UserPromptSubmit", () => {
  const raw = { hook_event_name: "UserPromptSubmit", session_id: THREAD, user_prompt: "hi", user_prompt_truncated: true };
  assert.deepEqual(peelUserPrompt(raw), { observation: { hook_event_name: "UserPromptSubmit", session_id: THREAD }, prompt: { text: "hi", truncated: true } });
  assert.deepEqual(peelUserPrompt({ hook_event_name: "Stop", user_prompt: "hi" }), { observation: { hook_event_name: "Stop" }, prompt: null });
  const plain = { hook_event_name: "Stop" };
  assert.equal(peelUserPrompt(plain).observation, plain, "a payload without the fields passes through untouched");
  assert.deepEqual(peelUserPrompt(null), { observation: null, prompt: null });
});

test("a UserPromptSubmit hands the typed text to the port after the observation commits; storage never holds it", async () => {
  const prompts = [];
  const sink = new HookObservationSink({ storage: store.storage, codes: STORAGE_CODES, userPrompt: (p) => prompts.push(p) });
  const { s, binding, key } = await running();
  sink.launch(key, ENTRY);
  const response = await sink.report(binding, body(s, "UserPromptSubmit", { user_prompt: TYPED }));
  assert.equal(response.kind, "observation");
  assert.equal(prompts.length, 1);
  const [p] = prompts;
  assert.deepEqual([p.session_id, p.runtime_epoch, p.agent_id, p.task_id, p.provider, p.text, p.truncated], [s.session_id, s.runtime_epoch, s.agent_id, task.task_id, "codex", TYPED, false]);
  assert.equal(typeof p.received_at, "number");
  const rows = await stored(s);
  assert.ok(rows.length > 2, "the observation was recorded");
  assert.ok(!rows.includes("beta flag"), "the observations table never holds prompt text");

  await sink.report(binding, body(s, "UserPromptSubmit", { user_prompt: "cut", user_prompt_truncated: true }));
  assert.equal(prompts.at(-1).truncated, true);
});

test("other events, rejected payloads, and refused tokens hand over nothing; a throwing port never fails the report", async () => {
  const prompts = [];
  const sink = new HookObservationSink({ storage: store.storage, codes: STORAGE_CODES, userPrompt: (p) => prompts.push(p) });
  const { s, binding, key } = await running();
  sink.launch(key, ENTRY);
  await sink.report(binding, body(s, "PreToolUse", { tool_name: "Bash", user_prompt: "SMUGGLED TEXT" }));
  await assert.rejects(sink.report(binding, body(s, "UserPromptSubmit", { session_id: "not-a-thread", user_prompt: TYPED })), (e) => e instanceof KspFailure);
  await assert.rejects(sink.report({ ...binding, kind: "report" }, body(s, "UserPromptSubmit", { user_prompt: TYPED })), (e) => e instanceof KspFailure);
  assert.equal(prompts.length, 0);
  assert.ok(!(await stored(s)).includes("SMUGGLED"));

  const throwing = new HookObservationSink({ storage: store.storage, codes: STORAGE_CODES, userPrompt: () => { throw new Error("port down"); } });
  throwing.launch(key, ENTRY);
  const response = await throwing.report(binding, body(s, "UserPromptSubmit", { user_prompt: TYPED }));
  assert.equal(response.kind, "observation");
});
