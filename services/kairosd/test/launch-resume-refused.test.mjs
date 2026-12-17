// KAI-233: `failed` means an agent never started. A resume the adapter or the host refuses keeps its
// conversation, so the session sleeps with no fault and Play works again; a refused first launch and
// a generic relaunch still fail. Startup repairs rows the old rule stored, and restarting an agent
// that never ran sends its recorded launch, first prompt included. Real journal, controlled host port.
import assert from "node:assert/strict";
import { test } from "node:test";
import { kimiAdapter, loadManifest, unknownEntry } from "@kairos/providers";
import { uuidv7 } from "@kairos/storage";
import { createBody, fakeHost, makePipeline, makeRepo, openLaunchStore, scratch, seedRepo } from "./launch-helpers.mjs";

const REVIEWED = loadManifest().find((e) => e.provider === "kimi" && e.version_range === ">=2.9.0 <2.10.0");
const UNREVIEWED = unknownEntry("kimi", "2.99.0", "macos");
const BIN = "/Users/x/.kimi-code/bin/kimi";
const CONVERSATION = "session_5faeebce-a084-425c-97f2-7c04b99e988f";

async function fixture(t, host = fakeHost()) {
  const store = await openLaunchStore(); t.after(() => store.close());
  const files = scratch("kairos-resume-refused-"); t.after(files.cleanup);
  const seeded = await seedRepo(store, makeRepo(files.dir));
  const probe = { entry: REVIEWED };
  const kimi = { adapter: kimiAdapter, async prepare(input) {
    return { entry: probe.entry, version: "2.9.0", request: { binary: BIN, runtime_version: "2.9.0", ...(Array.isArray(input.options.argv) ? { argv: input.options.argv } : {}), ...(Array.isArray(input.options.start_args) ? { start_args: input.options.start_args } : {}) } };
  } };
  const { pipeline } = makePipeline(store, { host, providers: { kimi } });
  const row = async (id) => (await store.all(`SELECT state, ended, epoch, remediation FROM sessions WHERE id = '${id}'`))[0];
  const faults = () => store.all("SELECT reason, resolved_at IS NOT NULL AS resolved, resolution FROM attention WHERE kind = 'runtime_fault' AND reason = 'launch_failed' ORDER BY raised_at");
  return { store, host, pipeline, seeded, probe, row, faults };
}
const refusal = (promise) => promise.then(() => null, (e) => e.error);
const resume = (f, id) => f.pipeline.resume({ command_id: uuidv7(), session_id: id }, "desktop");

/** A Kimi agent with a bound conversation whose process ended. */
async function asleep(f) {
  const created = await f.pipeline.create(createBody(f.seeded, { provider: "kimi", provider_options: {} }), "desktop");
  await f.store.run("agent.bind_provider_identity", { agent_id: created.agent_id, provider_session_id: CONVERSATION });
  await f.store.apply("session.trigger", { session_id: created.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason: "exited" }, exit: { reason: "exited", exit_code: 0 } });
  f.host.running.clear();
  return created;
}

test("an adapter's refusal of a resume (an unreviewed CLI version) leaves the session asleep, with no fault, and Play works later", async (t) => {
  const f = await fixture(t);
  const agent = await asleep(f);
  f.probe.entry = UNREVIEWED;
  const error = await refusal(resume(f, agent.session_id));
  assert.equal(error.code, "E_SPAWN_FAILED");
  assert.match(error.message, /resume is not verified for this Kimi version/, "the caller still hears why");
  const row = await f.row(agent.session_id);
  assert.deepEqual([row.state, row.ended, row.epoch], ["sleeping", null, 2]);
  assert.match(row.remediation, /conversation is unchanged/);
  assert.deepEqual(await f.faults(), []);
  f.probe.entry = REVIEWED;
  assert.equal((await resume(f, agent.session_id)).runtime_epoch, 3);
  assert.deepEqual(f.host.spawns.at(-1).argv.slice(0, 3), [BIN, "--session", CONVERSATION]);
});

test("a resume the PTY host cannot start also sleeps", async (t) => {
  const answers = { ok: true };
  const host = fakeHost({ answer: async () => (answers.ok ? { ok: true, body: { state: "running" } } : { ok: false, error: { code: "E_SPAWN_FAILED", message: "spawn refused", retryable: false } }) });
  const f = await fixture(t, host);
  const agent = await asleep(f);
  answers.ok = false;
  assert.equal((await refusal(resume(f, agent.session_id))).code, "E_SPAWN_FAILED");
  const row = await f.row(agent.session_id);
  assert.deepEqual([row.state, row.ended], ["sleeping", null]);
  assert.deepEqual(await f.faults(), []);
});

test("startup repairs a resume the old rule stored as failed, once, and clears its fault", async (t) => {
  const f = await fixture(t);
  const agent = await asleep(f);
  f.probe.entry = UNREVIEWED;
  await refusal(resume(f, agent.session_id));
  // The row and the fault exactly as kairosd stored them before KAI-233.
  await f.store.sql("UPDATE sessions SET state = 'failed', ended = 'launch_failed' WHERE id = ?", agent.session_id);
  await f.store.sql(`INSERT INTO attention (id, scope, task_id, agent_id, session_id, runtime_id, kind, reason, dedupe_key, summary, source, channel, raised_at, observed_at, status_event_seq, updated_at)
    SELECT ?, 'agent', task_id, agent_id, id, runtime_id, 'runtime_fault', 'launch_failed', 'agent:' || agent_id || ':runtime_fault:launch_failed', 'refused', 'coordinator', 'kairosd:supervision', 1, 1, 1, 1 FROM sessions WHERE id = ?`, uuidv7(), agent.session_id);
  const first = await f.store.apply("restart.repair_refused_resumes", {});
  assert.deepEqual(first.result ?? first, { repaired: [agent.session_id] });
  const row = await f.row(agent.session_id);
  assert.deepEqual([row.state, row.ended, row.epoch], ["sleeping", null, 2]);
  assert.deepEqual(await f.faults(), [{ reason: "launch_failed", resolved: 1, resolution: "cleared" }]);
  const again = await f.store.apply("restart.repair_refused_resumes", {});
  assert.deepEqual(again.result ?? again, { repaired: [] });
});

test("a first launch the host refuses is failed, the repair leaves it, and restarting the agent sends its prompt once", async (t) => {
  const answers = { ok: false };
  const host = fakeHost({ answer: async () => (answers.ok ? { ok: true, body: { state: "running" } } : { ok: false, error: { code: "E_SPAWN_FAILED", message: "spawn refused", retryable: false } }) });
  const f = await fixture(t, host);
  const options = { argv: ["-m", "kimi-code/k3"], start_args: ["fix the bug"] };
  const body = createBody(f.seeded, { provider: "kimi", provider_options: options });
  assert.equal((await refusal(f.pipeline.create(body, "desktop"))).code, "E_SPAWN_FAILED");
  const [failed] = await f.store.all("SELECT id, agent_id, state, ended FROM sessions");
  assert.deepEqual([failed.state, failed.ended], ["failed", "launch_failed"]);
  assert.deepEqual((await f.faults()).map((r) => r.resolved), [0]);
  const repair = await f.store.apply("restart.repair_refused_resumes", {});
  assert.deepEqual(repair.result ?? repair, { repaired: [] });

  answers.ok = true;
  const again = (over = {}) => f.pipeline.create({ command_id: uuidv7(), task_id: body.task_id, agent_id: failed.agent_id, provider: "kimi", provider_options: {}, cols: 80, rows: 24, ...over }, "desktop");
  const restarted = await again();
  assert.equal(restarted.agent_id, failed.agent_id, "the same agent, in its own workspace");
  assert.deepEqual(host.spawns.at(-1).argv, [BIN, "-m", "kimi-code/k3", "fix the bug"]);
  assert.deepEqual((await f.faults()).map((r) => r.resolved), [1], "the restart supersedes the fault");

  // It has run now: another relaunch is a fresh conversation and never repeats the prompt.
  await f.store.apply("session.trigger", { session_id: restarted.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason: "exited" }, exit: { reason: "exited", exit_code: 0 } });
  host.running.clear();
  await again();
  assert.deepEqual(host.spawns.at(-1).argv, [BIN]);
});

test("restart options the caller gives win over the recorded ones", async (t) => {
  const answers = { ok: false };
  const host = fakeHost({ answer: async () => (answers.ok ? { ok: true, body: { state: "running" } } : { ok: false, error: { code: "E_SPAWN_FAILED", message: "spawn refused", retryable: false } }) });
  const f = await fixture(t, host);
  const body = createBody(f.seeded, { provider: "kimi", provider_options: { argv: ["-m", "old"], start_args: ["the prompt"] } });
  await refusal(f.pipeline.create(body, "desktop"));
  const [failed] = await f.store.all("SELECT agent_id FROM sessions");
  answers.ok = true;
  await f.pipeline.create({ command_id: uuidv7(), task_id: body.task_id, agent_id: failed.agent_id, provider: "kimi", provider_options: { argv: ["-m", "new"] }, cols: 80, rows: 24 }, "desktop");
  assert.deepEqual(host.spawns.at(-1).argv, [BIN, "-m", "new", "the prompt"]);
});
