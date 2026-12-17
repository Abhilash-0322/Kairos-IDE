// agent.report kind "observation" (outline 1.9, KAI-036's hand-off; M4 sections 5.2 and 6.6, M8
// sections 8.1 to 8.4, M20 section 5): kairosd's sink for Codex hook reports, over real M5 storage
// and the real Codex adapter and manifest (@kairos/providers, never copied).
//   - a Stop moves a running session to waiting_input and raises exactly one record; a repeat
//     refreshes; PreToolUse resumes and resolves it; a re-entry within the debounce reopens it;
//   - hook health: pending at launch, trusted on the first authenticated hook, unavailable on
//     Codex's "ignoring ... hooks" warning, after which hooks are recorded and change nothing;
//   - the binding, a rejected payload, a replaced generation, and a non-hook provider write nothing;
//   - reports for one generation keep their arrival order.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { ksp } from "@kairos/ksp";
import { codexAdapter } from "@kairos/providers";
import { STORAGE_CODES } from "@kairos/storage";
import { openIdentityStore, seed, toRunning } from "./identity-helpers.mjs";

const { HandlerRegistry, KspFailure } = await import(new URL("../dist/ksp/handlers.js", import.meta.url).href);
const { HookObservationSink, registerObservations } = await import(new URL("../dist/ksp/observations.js", import.meta.url).href);

const IGNORED_HOOKS = readFileSync(new URL("../../../packages/providers/test/fixtures/codex-e1-dotted-state.stderr", import.meta.url), "utf8");
const ENTRY = codexAdapter.entries.find((e) => e.version_range === ">=0.165.0 <0.166.0");
const THREAD = "0193a3c4-0000-7000-8000-00000000c0de";

let store;
let task;
before(async () => {
  store = await openIdentityStore();
  ({ task } = await seed(store));
});
after(async () => store?.close());

const sinkFor = (storage = store.storage) => new HookObservationSink({ storage, codes: STORAGE_CODES });

async function running(provider = "codex") {
  const s = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider });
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

const stateOf = async (s) => (await store.all("SELECT state FROM sessions WHERE id = ?", s.session_id))[0].state;
const observations = async (s) => (await store.all("SELECT count(*) AS n FROM observations WHERE agent_id = ?", s.agent_id))[0].n;
const records = (s, kind) => store.all("SELECT * FROM attention WHERE agent_id = ? AND kind = ? ORDER BY raised_at, id", s.agent_id, kind);
const refusal = (codeName) => (error) => {
  assert.ok(error instanceof KspFailure, `${error}`);
  assert.equal(error.error.code, codeName, error.message);
  return true;
};

test("the registry row: agent.report kind observation is Telemetry, role hook, hook token only; other kinds are not registered yet", () => {
  const registry = new ksp.KspRegistry();
  const row = registry.lookup("agent.report", { kind: "observation" });
  assert.equal(row.class, "Telemetry");
  assert.deepEqual(row.roles, ["hook"]);
  assert.deepEqual(row.hook_tokens, ["hook"]);
  assert.equal(registry.lookup("agent.report", { kind: "stage" }), undefined);
  assert.equal(registry.validateBody("agent.report", "request", { kind: "observation", session_id: "0193a3c4-5d6e-7f80-9a1b-2c3d4e5f6a7b", runtime_epoch: 1, observation: { hook_event_name: "Stop", session_id: THREAD, kairos_observed_at: 1 } }), null);
});

test("outline gate: a Stop raises exactly one waiting_input record; a repeat refreshes; PreToolUse resolves it; a re-entry within the debounce reopens the same record", async () => {
  const sink = sinkFor();
  const { s, binding, key } = await running();
  sink.launch(key, ENTRY);
  assert.equal(sink.health(key).health, "pending");

  const first = await sink.report(binding, body(s, "Stop"));
  assert.equal(first.effect, "transition");
  assert.equal(await stateOf(s), "waiting_input");
  assert.equal(sink.health(key).health, "trusted", "the first authenticated hook makes the source trusted");
  let open = await records(s, "waiting_input");
  assert.equal(open.length, 1);
  assert.equal(open[0].resolved_at, null);
  assert.equal(open[0].source, "hook");
  assert.equal(open[0].channel, "codex:hook:Stop");

  assert.equal((await sink.report(binding, body(s, "Stop"))).effect, "refresh");
  open = await records(s, "waiting_input");
  assert.equal(open.length, 1, "a repeat raises nothing");
  assert.equal(open[0].raise_count, 1);

  assert.equal((await sink.report(binding, body(s, "PreToolUse", { tool_name: "shell" }))).effect, "transition");
  assert.equal(await stateOf(s), "running");
  open = await records(s, "waiting_input");
  assert.equal(open[0].resolution, "cleared");

  assert.equal((await sink.report(binding, body(s, "Stop"))).effect, "transition");
  open = await records(s, "waiting_input");
  assert.equal(open.length, 1, "re-entry within 10 s reopens the cleared record (M20 section 3.4 rule 4)");
  assert.equal(open[0].resolved_at, null);
  assert.equal(await observations(s), 4, "every accepted observation is recorded");
});

test("M2 without an app-server: Codex's 'ignoring ... hooks' warning makes the source unavailable; a hook is then recorded and changes nothing, and the source never climbs back", async () => {
  const sink = sinkFor();
  const { s, binding, key } = await running();
  sink.launch(key, ENTRY);
  assert.equal(sink.launchOutput(key, IGNORED_HOOKS).health, "unavailable");
  for (const event of ["Stop", "PermissionRequest", "Stop"]) {
    assert.equal((await sink.report(binding, body(s, event))).effect, "ignored", event);
  }
  assert.equal(await stateOf(s), "running");
  assert.equal((await records(s, "waiting_input")).length, 0);
  assert.equal((await records(s, "waiting_approval")).length, 0);
  assert.equal(await observations(s), 3);
  assert.equal(sink.health(key).health, "unavailable");
});

test("a rejected payload answers E_INVALID_ARGUMENT, writes nothing, and leaves the source pending", async () => {
  const sink = sinkFor();
  const { s, binding, key } = await running();
  sink.launch(key, ENTRY);
  const rejected = [
    body(s, "NotAHook"),
    body(s, "Stop", { session_id: "not-a-thread" }),
    { ...body(s, "Stop"), observation: "Stop" },
    body(s, "Stop", { pad: "x".repeat(70 * 1024) }),
  ];
  for (const b of rejected) await assert.rejects(sink.report(binding, b), refusal("E_INVALID_ARGUMENT"));
  assert.equal(await observations(s), 0);
  assert.equal(sink.health(key).health, "pending");
  assert.equal(await stateOf(s), "running");
});

test("M4 section 5.2: another session or epoch in the body, a report token, a replaced generation, or a non-hook connection gets E_RUNTIME_TOKEN and writes nothing", async () => {
  const sink = sinkFor();
  const a = await running();
  const b = await running();
  sink.launch(a.key, ENTRY);
  const before = await store.snapshot();
  await assert.rejects(sink.report(a.binding, body(b.s, "Stop")), refusal("E_RUNTIME_TOKEN"));
  await assert.rejects(sink.report(a.binding, { ...body(a.s, "Stop"), runtime_epoch: a.s.runtime_epoch + 1 }), refusal("E_RUNTIME_TOKEN"));
  await assert.rejects(sink.report({ ...a.binding, kind: "report" }, body(a.s, "Stop")), refusal("E_RUNTIME_TOKEN"));
  const later = { ...a.binding, runtime_epoch: a.s.runtime_epoch + 1 };
  await assert.rejects(sink.report(later, { ...body(a.s, "Stop"), runtime_epoch: later.runtime_epoch }), refusal("E_RUNTIME_TOKEN"));

  const handlers = new HandlerRegistry();
  registerObservations(handlers, async () => sink);
  const handler = handlers.get("agent.report").handler;
  for (const request of [{ role: "cli", binding: null }, { role: "hook", binding: null }, { role: "desktop", binding: a.binding }]) {
    await assert.rejects(Promise.resolve().then(() => handler(request, body(a.s, "Stop"))), refusal("E_RUNTIME_TOKEN"), JSON.stringify(request.role));
  }
  assert.deepEqual(await store.snapshot(), before, "nothing was written");
  assert.equal((await handler({ role: "hook", binding: a.binding }, body(a.s, "Stop"))).effect, "transition", "the bound hook connection is served");
});

test("a generation the coordinator never registered gets the unknown entry: the hook is recorded and ranks nothing", async () => {
  const sink = sinkFor();
  const { s, binding, key } = await running();
  assert.equal((await sink.report(binding, body(s, "Stop"))).effect, "ignored");
  assert.equal(await stateOf(s), "running");
  assert.equal(await observations(s), 1);
  assert.equal(sink.health(key).health, "trusted");
});

test("a provider without a Kairos-owned hook source (generic) gets E_INVALID_ARGUMENT", async () => {
  const sink = sinkFor();
  const { s, binding } = await running("generic");
  await assert.rejects(sink.report(binding, body(s, "Stop")), refusal("E_INVALID_ARGUMENT"));
  assert.equal(await observations(s), 0);
});

test("a session that moved after the sink read it keeps its newer state: the observation is recorded, the transition is not applied", async () => {
  // The read returns the session one revision behind, as if another writer committed in between.
  const behind = {
    query: async (name, params) => {
      const row = await store.storage.query(name, params);
      return name === "session.get" && row !== null ? { ...row, revision: row.revision - 1 } : row;
    },
    apply: (name, args) => store.storage.apply(name, args),
  };
  const sink = sinkFor(behind);
  const { s, binding, key } = await running();
  sink.launch(key, ENTRY);
  assert.equal((await sink.report(binding, body(s, "Stop"))).effect, "ignored");
  assert.equal(await stateOf(s), "running");
  assert.equal((await records(s, "waiting_input")).length, 0);
  assert.equal(await observations(s), 1);
});

test("20 concurrent reports for one generation commit in arrival order: the last one decides the state, and waiting_input holds one record", async () => {
  const sink = sinkFor();
  const { s, binding, key } = await running();
  sink.launch(key, ENTRY);
  const events = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? "Stop" : "PreToolUse"));
  const t0 = Date.now() - 1_000;
  const results = await Promise.all(events.map((event, i) => sink.report(binding, body(s, event, { kairos_observed_at: t0 + i }))));
  assert.deepEqual(
    results.map((r) => r.effect),
    events.map(() => "transition"),
  );
  assert.equal(await stateOf(s), "running", "the 20th report was PreToolUse");
  const waiting = await records(s, "waiting_input");
  assert.equal(waiting.length, 1, "ten entries, one record (reopened within the debounce)");
  assert.equal(waiting[0].resolution, "cleared");
  assert.equal(await observations(s), 20);
  console.log(`# hook sink: reports=20 transitions=${results.length} waiting_input_records=${waiting.length}`);
});
