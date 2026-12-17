// SOURCE PREPARATION ONLY, UNRUN. Sole combined native fixture for launch/status/usage.
// Focused contract/storage controls below are labeled separately from the actual daemon case.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { UUID_V7_PATTERN } from "@kairos/domain";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { codexAdapter, loadManifest, selectEntry } from "@kairos/providers";
import { openReaderDatabase } from "../../../packages/storage/dist/open.js";
import { startDaemon } from "../dist/daemon.js";
import { MAX_SOCKET_PATH_BYTES } from "../dist/paths.js";
import { createLaunchContextSource } from "../dist/launch/context.js";
import { withDevelopmentContract } from "../dist/development/tools/launch.js";
import { LAUNCH_HANDLER_MODULE, LaunchRuntime } from "../dist/launch/runtime.js";
import { launchUsageSeed, offerLaunchUsage, prepareLaunchUsage, readLaunchUsage } from "../dist/launch/usage.js";
import { openIdentityStore } from "./identity-helpers.mjs";
import { socketPath } from "./helpers.mjs";
import { authenticatedStatusDriverSource } from "./status-analytics-driver.mjs";
import { queries as launchQueries } from "../dist/launch/module.js";
import { createBody, fakeHost, makeRepo, scratch, seedRepo } from "./launch-helpers.mjs";

const CLI_MAIN = fileURLToPath(new URL("../../../apps/cli/dist/main.js", import.meta.url));
const SHIPPED = fileURLToPath(new URL("../../../migrations/kairos/", import.meta.url));
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const measured = (text = "private context 🐈\n") => ({ text, characters: [...text].length, estimated_tokens: Math.ceil([...text].length / 4),
  metadata_kind: "selector", x_tokens: 101, cap_tokens: 100, selected: [{ count: 2 }], excluded: [{ count: 3 }] });
const ref = () => ({ task_id: uuidv7(), agent_id: uuidv7(), session_id: uuidv7(), runtime_id: uuidv7(), runtime_epoch: 1 });
const prepared = () => { const key = ref(); return { key, value: prepareLaunchUsage(launchUsageSeed(measured(), "selected"), key,
  { provider: "generic", version: null }, { now: () => 12345, newId: uuidv7 }) }; };

test("launch usage contract: Unicode lengths and original selector counts only", () => {
  const block = measured();
  const seed = launchUsageSeed(block, "selected");
  assert.equal(seed.prompt_characters, [...block.text].length);
  assert.notEqual(seed.prompt_characters, block.text.length);
  assert.equal(seed.scoped_context_characters, seed.prompt_characters);
  assert.deepEqual([seed.x_tokens, seed.cap_tokens, seed.selected_facts, seed.excluded_facts], [101, 100, 2, 3]);
  assert.equal(seed.prompt_coverage, "kairos_provided_only"); assert.equal(seed.whole_provider_prompt_characters, null);
  assert.ok(!JSON.stringify(seed).includes("private context"));
});

test("launch usage contract: actual empty selector preserves configured budgets and zero facts", async (t) => {
  const files = scratch("kairos-usage-selector-"); t.after(files.cleanup);
  const source = createLaunchContextSource({ support: files.dir }, { x_tokens: 43, h_tokens: 42 });
  const block = await source({ task_id: uuidv7(), agent_id: uuidv7(), project_id: null, task_key: "KAI-123" });
  const seed = launchUsageSeed(block, "selected");
  assert.equal(block.metadata_kind, "selector");
  assert.deepEqual([seed.prompt_characters, seed.scoped_context_characters, seed.selected_facts, seed.excluded_facts], [0, 0, 0, 0]);
  assert.deepEqual([seed.x_tokens, seed.cap_tokens], [43, 42]);
});

test("launch usage contract: legacy, failed and disabled measurements stay explicit", () => {
  const block = { text: "", characters: 0, estimated_tokens: 0 };
  const legacy = launchUsageSeed(block, "selected");
  assert.equal(legacy.context_metadata, "legacy_unknown");
  assert.deepEqual([legacy.x_tokens, legacy.cap_tokens, legacy.selected_facts, legacy.excluded_facts], [null, null, null, null]);
  const failed = launchUsageSeed(block, "selection_failed", { x_tokens: 73, cap_tokens: 72 });
  assert.deepEqual([failed.context_metadata, failed.x_tokens, failed.cap_tokens, failed.selected_facts, failed.excluded_facts], ["selection_failed", 73, 72, 0, null]);
  assert.equal(launchUsageSeed(block, "disabled").context_metadata, "disabled");
  assert.equal(launchUsageSeed({ ...block, metadata_kind: "selector" }, "selected"), null, "invalid required production metadata cannot become legacy metrics");
});

test("launch usage contract: immutable UUID pair and strict count-only exact-generation descriptor", () => {
  const { key, value } = prepared();
  assert.equal(value.eligible, false); assert.ok(Object.isFrozen(value.manifest));
  assert.match(value.manifest.agent_launch_event_id, UUID_V7_PATTERN); assert.match(value.manifest.scoped_context_event_id, UUID_V7_PATTERN);
  assert.notEqual(value.manifest.agent_launch_event_id, value.manifest.scoped_context_event_id);
  assert.equal(value.manifest.ts, 12345); assert.equal(value.manifest.provider_version, null); assert.equal(value.manifest.model, null);
  assert.deepEqual(readLaunchUsage(JSON.parse(JSON.stringify(value)), key), value);
  for (const field of ["task_id", "agent_id", "session_id", "runtime_id"]) assert.equal(readLaunchUsage(value, { ...key, [field]: uuidv7() }), null);
  assert.equal(readLaunchUsage(value, { ...key, runtime_epoch: 2 }), null);
  for (const field of ["text", "hash", "argv", "env", "path", "token"]) assert.equal(readLaunchUsage({ ...value, manifest: { ...value.manifest, [field]: "private" } }, key), null);
  assert.equal(readLaunchUsage(undefined, key), null, "legacy absent descriptor has no backfill");
});

test("launch usage contract: absent, throwing and accidentally async observers cannot fail launch", async () => {
  const { value } = prepared(); const traces = [];
  const trace = (event) => traces.push(event);
  assert.doesNotThrow(() => offerLaunchUsage(undefined, value.manifest, trace));
  assert.doesNotThrow(() => offerLaunchUsage({ recordLaunch() { throw new Error("private observer error"); } }, value.manifest, trace));
  assert.doesNotThrow(() => offerLaunchUsage({ recordLaunch() { return Promise.reject(new Error("private async error")); } }, value.manifest, trace));
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(traces, ["analytics.launch_offer_failed", "analytics.launch_offer_failed"]);
  assert.doesNotThrow(() => offerLaunchUsage({ recordLaunch() { throw new Error("observer"); } }, value.manifest, () => { throw new Error("trace"); }));
});

async function storageFixture(t, { host = fakeHost(), storage: wrap = (storage) => storage, context = async () => measured(), usage, usageFactory, modules = [], statusObserver, providers, lifecycle } = {}) {
  const store = await openIdentityStore({ migrationsDir: SHIPPED, modules: [LAUNCH_HANDLER_MODULE, ...modules] }); t.after(() => store.close());
  const files = scratch("kairos-usage-store-"); t.after(files.cleanup);
  const seeded = await seedRepo(store, makeRepo(files.dir));
  const offers = [];
  const options = { storage: wrap(store.storage), installId: "usage-source-test", runtimesDir: join(store.dir, "runtimes"), supportDir: store.dir,
    socketPath: socketPath(store.dir), host: async () => host.port, publish() {}, trace() {}, newId: uuidv7,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TERM: "xterm-256color" }, context,
    ...(statusObserver === undefined ? {} : { statusObserver }), ...(providers === undefined ? {} : { providers }),
    ...(lifecycle === undefined ? {} : { lifecycle }),
    usage: usageFactory ? usageFactory(store) : usage ?? { recordLaunch: (manifest) => offers.push(manifest) } };
  const runtime = new LaunchRuntime(options);
  const descriptor = async (session) => {
    const [row] = await store.all("SELECT recovery_payload FROM operations WHERE resource_id = ? AND kind IN ('session.spawn','session.resume') ORDER BY created_at DESC, id DESC LIMIT 1", session.session_id);
    return JSON.parse(row.recovery_payload).launch.usage;
  };
  return { store, seeded, runtime, offers, host, options, descriptor };
}

test("launch usage storage: eligibility shares receipt commit, replay and recovery retain original manifest", async (t) => {
  let block = measured(); let finishReturned = false;
  const f = await storageFixture(t, { context: async () => block, storage: (real) => ({
    command: (...args) => real.command(...args), query: (...args) => real.query(...args),
    apply: async (name, args) => { const result = await real.apply(name, args); if (name === "launch.finish") finishReturned = true; return result; },
  }), usage: { recordLaunch: (manifest) => { assert.equal(finishReturned, true, "offer must follow real terminal apply COMMIT"); f.offers.push(manifest); } } });
  const body = createBody(f.seeded); const made = await f.runtime.pipeline.create(body);
  const stored = await f.descriptor(made);
  assert.equal(stored.eligible, true); assert.equal(f.offers.length, 1); assert.deepEqual(f.offers[0], stored.manifest);
  assert.equal((await f.store.all("SELECT * FROM command_receipts WHERE command_id = ?", body.command_id)).length, 1);
  assert.equal(made.receipt.replayed, false);
  assert.equal((await f.runtime.pipeline.create(body)).receipt.replayed, true); assert.equal(f.offers.length, 1);
  block = measured("CHANGED context must not be recomposed on adoption");
  const adopted = new LaunchRuntime(f.options); await adopted.recover(); await adopted.recover();
  assert.equal(f.offers.length, 3); assert.deepEqual(f.offers, [stored.manifest, stored.manifest, stored.manifest]);
  assert.deepEqual(await f.descriptor(made), stored); assert.equal(f.host.spawns.length, 1);
  const exact = { task_id: stored.manifest.task_id, agent_id: stored.manifest.agent_id, session_id: stored.manifest.session_id,
    runtime_id: stored.manifest.runtime_id, runtime_epoch: stored.manifest.runtime_epoch };
  assert.deepEqual(await adopted.recordedVersion(exact), { ...exact, provider: "generic", version: null });
  for (const field of ["task_id", "agent_id", "session_id", "runtime_id"]) assert.equal(await adopted.recordedVersion({ ...exact, [field]: uuidv7() }), null);
  assert.equal(await adopted.recordedVersion({ ...exact, runtime_epoch: 2 }), null);
  await f.store.sql("UPDATE operations SET recovery_payload = json_remove(recovery_payload, '$.launch.usage') WHERE kind = 'session.spawn' AND resource_id = ?", made.session_id);
  await adopted.recover(); assert.equal(f.offers.length, 3, "legacy descriptor absence never fabricates backfill");
});

test("launch usage storage: failed host spawn remains ineligible and never offers", async (t) => {
  const host = fakeHost({ answer: () => ({ ok: false, error: { code: "E_SPAWN_FAILED", message: "injected host refusal", retryable: false } }) });
  const f = await storageFixture(t, { host });
  await assert.rejects(f.runtime.pipeline.create(createBody(f.seeded)));
  const [row] = await f.store.all("SELECT recovery_payload FROM operations WHERE kind = 'session.spawn'");
  assert.equal(JSON.parse(row.recovery_payload).launch.usage.eligible, false); assert.equal(f.offers.length, 0);
  await f.runtime.recover(); assert.equal(f.offers.length, 0);
});

test("launch usage storage: open host work has immutable descriptor but no eligible offer", async (t) => {
  const entered = deferred(); const release = deferred();
  const host = fakeHost({ answer: async () => { entered.resolve(); await release.promise; return { ok: true, body: { state: "running" } }; } });
  const f = await storageFixture(t, { host });
  const body = createBody(f.seeded); const result = f.runtime.pipeline.create(body);
  try {
    await entered.promise;
    const [row] = await f.store.all("SELECT recovery_payload FROM operations WHERE kind = 'session.spawn'");
    const before = JSON.parse(row.recovery_payload).launch.usage;
    assert.equal(before.eligible, false); assert.equal(f.offers.length, 0);
    assert.equal((await f.store.all("SELECT * FROM command_receipts WHERE command_id = ?", body.command_id)).length, 0);
    release.resolve(); const made = await result;
    assert.deepEqual(await f.descriptor(made), { ...before, eligible: true }); assert.deepEqual(f.offers, [before.manifest]);
  } finally { release.resolve(); await result.catch(() => {}); }
});

test("launch usage storage: lost postcommit answer recovers same pair without another host spawn", async (t) => {
  let lost = false;
  const f = await storageFixture(t, { storage: (real) => ({
    command: (...args) => real.command(...args), query: (...args) => real.query(...args),
    apply: async (name, args) => { const result = await real.apply(name, args); if (name === "launch.finish" && !lost) { lost = true; throw new Error("injected after receipt commit"); } return result; },
  }) });
  const body = createBody(f.seeded);
  // A lost internal completion answer is an injected commit/offer gap, not a PTY transport test.
  await f.runtime.pipeline.create(body).catch(() => {});
  const [row] = await f.store.all("SELECT recovery_payload FROM operations WHERE kind = 'session.spawn'");
  const stored = JSON.parse(row.recovery_payload).launch.usage;
  assert.equal(lost, true); assert.equal(stored.eligible, true); assert.equal(f.offers.length, 0);
  const recovered = new LaunchRuntime({ ...f.options, storage: f.store.storage }); await recovered.recover();
  assert.deepEqual(f.offers, [stored.manifest]); assert.equal(f.host.spawns.length, 1);
  assert.equal((await recovered.pipeline.create(body)).receipt.replayed, true);
});

// These focused controls consume captured writer results, not a later asynchronous status
// query. No additional native workflow or resolver implementation is introduced.
test("launch usage status: finish and consecutive process commits retain exact ordered historical snapshots", async (t) => {
  const commits = []; const delivered = [];
  const f = await storageFixture(t, { statusObserver: { committed: (capture) => delivered.push({ capture, commit: commits.at(-1) }) }, storage: (real) => ({
    command: (...args) => real.command(...args), query: (...args) => real.query(...args),
    apply: async (name, args) => { const result = await real.apply(name, args); if (["launch.finish", "session.trigger"].includes(name)) commits.push({ name, args, result: result.result }); return result; },
  }) });
  const body = createBody(f.seeded); const made = await f.runtime.pipeline.create(body);
  const [record] = await f.runtime.load();
  assert.equal(delivered.length, 1); assert.equal(delivered[0].capture.inputs.session.state, "running", "successful finish captures running, not an initial starting hint");
  // Queue both changes before allowing the caller to inspect them. Reading latest state later
  // would collapse the intermediate terminating transaction into the final sleeping state.
  f.runtime.observe([{ ...record, state: "terminating" }]);
  f.runtime.observe([{ ...record, state: "exited", exit: { reason: "exited", code: 0, signal: null } }]);
  await f.runtime.settled();
  assert.deepEqual(delivered.map((row) => row.commit.name), ["launch.finish", "session.trigger", "session.trigger"]);
  assert.deepEqual(delivered.map((row) => row.capture.inputs.session.state), ["running", "running", "sleeping"]);
  assert.deepEqual(delivered.map((row) => row.capture.inputs.session.terminating), [0, 1, 0]);
  for (const [index, row] of delivered.entries()) {
    assert.equal(row.commit.args.capture_status, true);
    assert.strictEqual(row.capture, row.commit.result.status_capture, "notify exactly the returned committed snapshot, never recapture current state");
    assert.equal(row.capture.ref.session_id, made.session_id); assert.equal(row.capture.ref.agent_id, made.agent_id);
    assert.equal(row.capture.ref.runtime_epoch, 1); assert.equal(row.capture.inputs.session.runtime_id, row.capture.ref.runtime_id);
    if (index > 0) assert.ok(row.capture.session_revision > delivered[index - 1].capture.session_revision);
  }
  assert.equal(delivered[1].capture.inputs.session.terminating, 1, "earlier captured frame stays immutable after the next commit");
  const serializedReceipt = (await f.store.all("SELECT result_json FROM command_receipts WHERE command_id = ?", body.command_id))[0].result_json;
  assert.doesNotMatch(serializedReceipt + JSON.stringify(made), /status_capture|usage_manifest|input_stamp|session_revision/);
  const beforeReplay = delivered.length;
  assert.equal((await f.runtime.pipeline.create(body)).receipt.replayed, true); assert.equal(delivered.length, beforeReplay);
});

test("launch usage status: failed finish captures its session after commit without delivered usage or observer authority", async (t) => {
  const delivered = [];
  const host = fakeHost({ answer: () => ({ ok: false, error: { code: "E_SPAWN_FAILED", message: "controlled failed host", retryable: false } }) });
  const f = await storageFixture(t, { host, statusObserver: { committed: (capture) => { delivered.push(capture); throw new Error("optional observer fault"); } } });
  const body = createBody(f.seeded);
  const failure = await f.runtime.pipeline.create(body).then(() => null, (error) => error);
  assert.equal(failure.error.code, "E_SPAWN_FAILED"); assert.equal(delivered.length, 1); assert.equal(f.offers.length, 0);
  const capture = delivered[0];
  assert.equal(capture.inputs.session.state, "failed"); assert.equal(capture.inputs.session.ended, "launch_failed");
  assert.equal(capture.ref.session_id, capture.inputs.session.id); assert.notEqual(capture.ref.session_id, capture.ref.agent_id);
  const [receipt] = await f.store.all("SELECT result_json FROM command_receipts WHERE command_id = ?", body.command_id);
  assert.doesNotMatch(receipt.result_json + JSON.stringify(failure.error), /status_capture|usage_manifest|input_stamp|session_revision/);
  const replay = await f.runtime.pipeline.create(body).then(() => null, (error) => error);
  assert.equal(replay.error.details.receipt.replayed, true); assert.equal(delivered.length, 1); assert.equal(host.spawns.length, 1);
});

test("launch usage status: terminal resume finish captures the same session and fresh runtime without leaking metadata", async (t) => {
  const files = scratch("kairos-status-resume-"); t.after(files.cleanup);
  const home = join(files.dir, "provider-home"); mkdirSync(home);
  const entry = selectEntry(loadManifest(), "codex", "0.165.0", "macos");
  const binding = { adapter: codexAdapter, prepare: async () => ({ entry, version: "0.165.0", request: { binary: "/fixture/scripted-provider", codex_home: realpathSync(home),
    tmp_roots: [], runtime_version: "0.165.0", argv: ["-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true"] },
    env: { CODEX_HOME: { literal: realpathSync(home) } } }) };
  const delivered = [];
  const host = fakeHost({ answer: (_body, n) => ({ ok: true, body: n === 2 ? { state: "exited", exit: { reason: "exited", code: 0, signal: null } } : { state: "running" } }) });
  const f = await storageFixture(t, { host, providers: { codex: binding }, statusObserver: { committed: (capture) => delivered.push(capture) } });
  const made = await f.runtime.pipeline.create(createBody(f.seeded, { provider: "codex", provider_options: {} }));
  const firstRuntime = delivered[0].ref.runtime_id;
  const conversation = uuidv7(); await f.store.run("agent.bind_provider_identity", { agent_id: made.agent_id, provider_session_id: conversation });
  const [record] = await f.runtime.load();
  f.runtime.observe([{ ...record, state: "exited", exit: { reason: "exited", code: 0, signal: null } }]); await f.runtime.settled(); host.running.clear();
  const resumeBody = { command_id: uuidv7(), session_id: made.session_id };
  const resumed = await f.runtime.pipeline.resume(resumeBody);
  const terminal = delivered.at(-1);
  assert.equal(terminal.ref.session_id, made.session_id); assert.equal(terminal.ref.agent_id, made.agent_id); assert.equal(terminal.ref.runtime_epoch, 2);
  assert.notEqual(terminal.ref.runtime_id, firstRuntime); assert.equal(terminal.inputs.session.state, "sleeping"); assert.equal(JSON.parse(terminal.inputs.session.exit_json).reason, "exited");
  assert.equal(resumed.session_id, made.session_id); assert.equal(resumed.runtime_epoch, 2); assert.equal(resumed.receipt.replayed, false);
  assert.equal(f.offers.length, 2, "both host-confirmed generations are eligible, including immediate terminal resume");
  const [receipt] = await f.store.all("SELECT result_json FROM command_receipts WHERE command_id = ?", resumeBody.command_id);
  assert.deepEqual(JSON.parse(receipt.result_json), { session_id: made.session_id, runtime_epoch: 2 });
  assert.doesNotMatch(JSON.stringify(resumed), /status_capture|usage_manifest|input_stamp|session_revision/);
  const count = delivered.length;
  assert.equal((await f.runtime.pipeline.resume(resumeBody)).receipt.replayed, true); assert.equal(delivered.length, count); assert.equal(host.spawns.length, 2);
});

test("launch usage status: health downgrade captures its committed policy before notifying the same sink", async (t) => {
  const entered = deferred(); const release = deferred(); t.after(() => release.resolve());
  const commits = []; const delivered = [];
  const privateWarning = "PRIVATE_PTY_WARNING_MUST_NOT_ENTER_CAPTURE";
  const lifecycle = { launch() {}, launchOutput: () => ({ health: "unavailable", reason: privateWarning }), end() {} };
  const f = await storageFixture(t, { lifecycle, statusObserver: { committed: (capture) => delivered.push({ capture, commit: commits.at(-1) }) }, storage: (real) => ({
    command: (...args) => real.command(...args), query: (...args) => real.query(...args),
    apply: async (name, args) => {
      if (name === "launch.hook_health") { entered.resolve(); await release.promise; }
      const result = await real.apply(name, args);
      if (["launch.finish", "launch.hook_health"].includes(name)) commits.push({ name, args, result: result.result });
      return result;
    },
  }) });
  const body = createBody(f.seeded); const made = await f.runtime.pipeline.create(body);
  assert.equal(delivered.length, 1); const before = delivered[0].capture;
  const sessionBefore = await f.store.all("SELECT * FROM sessions WHERE id = ?", made.session_id);
  const usageBefore = await f.descriptor(made);
  const [originalOperation] = await f.store.all("SELECT id FROM operations WHERE kind = 'session.spawn' AND resource_id = ?", made.session_id);
  // A private negative control, not a real resume: a newer prepared descriptor belongs to
  // another runtime and must never receive the current generation's health downgrade.
  const futureId = uuidv7(); const futureAt = Date.now() + 1_000;
  const futurePayload = { runtime_id: uuidv7(), runtime_epoch: 2,
    launch: { runtime: { provider: "generic", version: "future-version-must-not-be-used", hooks: "enabled" }, hook_health: { health: "pending" } } };
  await f.store.sql("INSERT INTO operations (id, kind, phase, resource_id, recovery_payload, task_id, created_at, updated_at) VALUES (?, 'session.resume', 'intended', ?, ?, ?, ?, ?)",
    futureId, made.session_id, JSON.stringify(futurePayload), f.seeded.task_id, futureAt, futureAt);
  const futureBefore = await f.store.all("SELECT * FROM operations WHERE id = ?", futureId);
  try {
    f.runtime.launchOutput({ session_id: made.session_id, runtime_epoch: 1 }, Buffer.from(privateWarning));
    await entered.promise;
    assert.equal(delivered.length, 1, "queued memory downgrade alone cannot publish a committed health frame");
    const [pending] = await f.store.all("SELECT json_extract(recovery_payload, '$.launch.hook_health.health') AS health FROM operations WHERE kind = 'session.spawn' AND resource_id = ?", made.session_id);
    assert.equal(pending.health, null);
    release.resolve(); await f.runtime.settled();
    assert.equal(delivered.length, 2); const after = delivered[1];
    assert.equal(after.commit.name, "launch.hook_health"); assert.equal(after.commit.args.capture_status, true); assert.equal(after.commit.result.changed, true);
    assert.strictEqual(after.capture, after.commit.result.status_capture, "deliver only the exact returned post-COMMIT capture");
    assert.deepEqual(after.capture.ref, before.ref); assert.equal(after.capture.session_revision, before.session_revision);
    assert.notEqual(after.capture.input_stamp, before.input_stamp, "committed health policy changes the coherent stamp without a state transition");
    assert.deepEqual(after.capture.policy_inputs, { provider: "generic", version: null, hooks: "none", health: "unavailable" });
    assert.doesNotMatch(JSON.stringify(after.capture), new RegExp(privateWarning));
    assert.deepEqual(await f.store.all("SELECT * FROM sessions WHERE id = ?", made.session_id), sessionBefore);
    const [originalAfter] = await f.store.all("SELECT recovery_payload FROM operations WHERE id = ?", originalOperation.id);
    assert.deepEqual(JSON.parse(originalAfter.recovery_payload).launch.usage, usageBefore); assert.equal(f.offers.length, 1);
    assert.deepEqual(await f.store.all("SELECT * FROM operations WHERE id = ?", futureId), futureBefore, "newer prepared/foreign runtime descriptor stays byte-identical");
    f.runtime.launchOutput({ session_id: made.session_id, runtime_epoch: 1 }, Buffer.from(privateWarning)); await f.runtime.settled();
    assert.equal(commits.filter((row) => row.name === "launch.hook_health").length, 1); assert.equal(delivered.length, 2, "same-generation warning is persisted/notified once");
    const [receipt] = await f.store.all("SELECT result_json FROM command_receipts WHERE command_id = ?", body.command_id);
    assert.doesNotMatch(receipt.result_json + JSON.stringify(made), /status_capture|policy_inputs|input_stamp/);
  } finally { release.resolve(); }
});

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === "ESRCH") return false; throw error; } };
const processRead = (binary, args, allowAbsent = false) => {
  const result = spawnSync(binary, args, { encoding: "utf8", timeout: 3_000 });
  assert.ok(!result.error && result.signal === null, "bounded fixture identity audit failed");
  if (allowAbsent && result.status === 1 && result.stdout.trim() === "" && result.stderr.trim() === "") return "";
  assert.equal(result.status, 0, "identity lookup failure is not proof of process absence");
  return result.stdout.trim();
};
const birth = (pid) => processRead("/bin/ps", ["-p", String(pid), "-o", "lstart="], true);
const inspect = (pid, descriptor) => processRead("lsof", ["-a", "-p", String(pid), "-d", descriptor, "-Fn"]);
const argsOf = (pid) => processRead("/bin/ps", ["-p", String(pid), "-o", "args="]).split(/\s+/);
async function stopOwned(identity, verify) {
  if (!identity || !alive(identity.pid)) return;
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    assert.ok(identity.started && birth(identity.pid) === identity.started, "PID birth changed; refuse signal");
    verify(identity.pid);
    // Verification performs OS lookups. Recheck the original birth immediately before EACH
    // signal, including KILL; an exit/reused PID during verification never grants ownership.
    const lastBirth = birth(identity.pid);
    if (lastBirth === "") return;
    assert.equal(lastBirth, identity.started, "PID birth changed during verification; refuse signal");
    try { process.kill(identity.pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
    const end = performance.now() + 3_000;
    while (alive(identity.pid) && performance.now() < end) await sleep(20);
    if (!alive(identity.pid)) return;
  }
  assert.fail("owned launch usage fixture process survived cleanup");
}

// Exactly ONE actual native workflow. No identity-discovery replay, live provider or seeded
// telemetry. Known conversation identity is explicitly seeded at the planned stopped-daemon gap;
// authenticated hooks report status, not canonical conversation identity.
test("launch usage actual: daemon/native automatic counts, status feedback, recovery and private analytics absence", { timeout: 60_000, skip: !process.env.KAIROS_PTY_BIN }, async (t) => {
  assert.ok(process.env.KAIROS_PTY_BIN, "reviewed native host REQUIRED, zero required skips");
  const native = realpathSync(process.env.KAIROS_PTY_BIN); const node = realpathSync(process.execPath);
  const files = scratch("kairos-launch-usage-"); const repo = makeRepo(files.dir);
  // The root supervisor pins this exact ABSENT trusted root separately from its TMP/snapshot.
  // No path is inferred from child arguments, diagnostics or a wrapper convention.
  const requestedSupport = process.env.KAIROS_LAUNCH_USAGE_SUPPORT_ROOT;
  if (requestedSupport !== undefined) assert.ok(isAbsolute(requestedSupport), "explicit support root must be absolute");
  const support = requestedSupport === undefined
    ? mkdtempSync(join(homedir(), "Library", "Caches", "kairos", "lu-")) : requestedSupport;
  if (requestedSupport !== undefined) mkdirSync(support, { mode: 0o700 }); // EEXIST refuses; never reuse or choose another root.
  const endpoint = join(support, "run", "pty.sock");
  assert.ok(Buffer.byteLength(endpoint) <= MAX_SOCKET_PATH_BYTES, "request private TMP must preserve the existing socket path guard");
  const provider = join(files.dir, "usage-provider.mjs");
  const home = join(files.dir, "provider-home"); mkdirSync(home);
  const conversation = uuidv7(); // Known fixture conversation, not initial identity-discovery evidence.
  const canary = `PRIVATE_USAGE_CONTEXT_${uuidv7()}_🐈`;
  const identityPath = join(support, "fixture-identities.json");
  const proofs = (epoch) => join(support, `provider-${epoch}.json`);
  const proof = (epoch) => existsSync(proofs(epoch)) ? JSON.parse(readFileSync(proofs(epoch), "utf8")) : null;
  const clients = []; const allClients = []; const natives = []; const providers = []; const traces = [];
  const cliChildren = []; const cliAssertions = { primary_create: false, text_replay: false, conflict_body: false, conflict_type: false, failed_session_text: false };
  const cliTmp = join(support, "cli-tmp"); mkdirSync(cliTmp, { mode: 0o700 });
  const providerBirthsPath = join(support, "provider-births.jsonl");
  const providerBirths = () => existsSync(providerBirthsPath) ? readFileSync(providerBirthsPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  const hostEffects = () => readFileSync(join(support, "logs", "kairos-pty.log"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    .filter((row) => ["spawn", "spawn_failed", "terminate", "terminate_forced"].includes(row.event));
  let daemon; let reader; let store; let instances = 0; let complete = false;
  let knownConversationSeededAtPlannedRestart = false;
  const identities = () => writeFileSync(identityPath, JSON.stringify({ owner_test_pid: process.pid, endpoint, native: natives, providers, cli: cliChildren.map((row) => row.identity ?? { pid: row.child.pid, started: null }), provider_script: provider }), { mode: 0o600 });
  identities();
  const waitFor = async (predicate) => { while (!await predicate()) await sleep(20, undefined, { signal: t.signal }); };
  const addProvider = (row) => {
    if (!providers.some((entry) => entry.pid === row.pid)) {
      assert.ok(alive(row.pid)); providers.push({ pid: row.pid, started: birth(row.pid), epoch: row.epoch, cwd: row.cwd, script: provider }); identities();
    }
  };
  // Source-only adaptation of accepted CLI argv/journal helpers. This raw helper never
  // forces JSON/success and adds no retry/timeout override. First births are immutable.
  const cli = async (label, args) => {
    const at = args.indexOf("--"); const flags = ["--support", support];
    const argv = at < 0 ? [...args, ...flags] : [...args.slice(0, at), ...flags, ...args.slice(at)];
    const child = spawn(node, [CLI_MAIN, ...argv], { cwd: cliTmp, env: { ...process.env, TMPDIR: cliTmp }, stdio: ["ignore", "pipe", "pipe"] });
    const entry = { label, child, settled: false, result: null }; cliChildren.push(entry);
    let stdout = "", stderr = "", spawnError;
    child.stdout.on("data", (chunk) => { stdout += chunk; }); child.stderr.on("data", (chunk) => { stderr += chunk; });
    const done = new Promise((resolve) => {
      child.once("error", (error) => { spawnError = error.name; });
      child.once("close", (code, signal) => { entry.settled = true; resolve({ code, signal, stdout, stderr }); });
    });
    const identity = child.pid ? Object.freeze({ pid: child.pid, started: birth(child.pid), executable: node, main: CLI_MAIN, support, label }) : null;
    Object.defineProperty(entry, "identity", { value: identity, enumerable: true, writable: false, configurable: false });
    identities(); assert.ok(identity?.started, "capture first CLI birth before following process tree");
    const result = await done; entry.result = { code: result.code, signal: result.signal };
    assert.equal(spawnError, undefined, "actual CLI must start"); assert.equal(result.signal, null);
    if (process.env.KAIROS_LAUNCH_USAGE_EVIDENCE_DIR) writeFileSync(join(process.env.KAIROS_LAUNCH_USAGE_EVIDENCE_DIR, `cli-${label}.json`), JSON.stringify(result, null, 2), { mode: 0o600 });
    return result;
  };
  const stopDaemon = async () => {
    for (const client of clients.splice(0)) client.close();
    if (daemon) { daemon.stop(); await daemon.stopped; daemon = null; }
  };
  t.after(async () => {
    const cleanupErrors = [];
    const stage = async (name, action) => {
      try { await action(); } catch (error) { cleanupErrors.push({ stage: name, error: error?.name ?? "Error" }); }
    };
    for (const entry of cliChildren) await stage(`cli-containment:${entry.label}`, async () => {
      if (entry.identity && alive(entry.identity.pid) && birth(entry.identity.pid) !== entry.identity.started) return;
      await stopOwned(entry.identity, (pid) => {
        assert.ok(inspect(pid, "txt").split("\n").includes(`n${node}`));
        const args = argsOf(pid); assert.ok(args.includes(CLI_MAIN)); assert.equal(args[args.indexOf("--support") + 1], support);
      });
    });
    await stage("daemon-stop", stopDaemon);
    await stage("reader-close", () => reader?.close());
    await stage("store-close", async () => { await store?.close({ keep: true }); });
    // Each failed read or late-discovery lookup is isolated from every remaining containment.
    // Never replace a first-seen birth with a late PID lookup.
    for (const epoch of [1, 2, 3]) await stage(`late-provider-proof:${epoch}`, () => {
      const late = proof(epoch);
      if (late && alive(late.pid)) addProvider(late);
    });
    for (const identity of providers) await stage(`provider-containment:${identity.epoch}`, async () => {
      await stopOwned(identity, (pid) => {
        assert.ok(inspect(pid, "txt").split("\n").includes(`n${node}`)); assert.ok(argsOf(pid).includes(provider));
        assert.ok(inspect(pid, "cwd").split("\n").includes(`n${identity.cwd}`));
      });
    });
    for (const identity of natives) await stage(`native-containment:${identity.pid}`, async () => {
      await stopOwned(identity, (pid) => {
        assert.ok(inspect(pid, "txt").split("\n").includes(`n${native}`));
        const args = argsOf(pid); assert.equal(args[args.indexOf("--endpoint") + 1], endpoint);
      });
    });
    const audit = async (kind, entries) => {
      const rows = [];
      for (const identity of entries) await stage(`${kind}-final-audit:${identity?.pid ?? "unknown"}`, () => {
        const row = { first_birth: identity ?? null, original_absent: null, state: "unverified" }; rows.push(row);
        assert.ok(identity?.started, "missing original process birth is an explicit audit failure");
        const current = birth(identity.pid);
        row.original_absent = current === "" || current !== identity.started;
        row.state = current === "" ? "absent" : current !== identity.started ? "pid-reused" : "matching-birth";
      });
      return rows;
    };
    // Run each audit independently. Empty or partially discovered sets cannot imply success.
    const cliAudit = await audit("cli", cliChildren.map((row) => row.identity));
    const providerAudit = await audit("provider", providers);
    const nativeAudit = await audit("native", natives);
    const cliAbsent = cliAudit.length === 5 && cliAudit.every((row) => row.original_absent === true);
    const providersAbsent = providerAudit.length === 3 && providerAudit.every((row) => row.original_absent === true);
    const nativeAbsent = nativeAudit.length > 0 && nativeAudit.every((row) => row.original_absent === true);
    if (!cliAbsent || !providersAbsent || !nativeAbsent) cleanupErrors.push({ stage: "required-identity-coverage", error: "IncompleteOrLiveBirthAudit" });
    const diagnostics = { complete, scripted_provider_only: true, native_executed: natives.length > 0, daemon_instances: instances,
      known_conversation_seeded_at_planned_restart: knownConversationSeededAtPlannedRestart, initial_identity_discovery_claim: false, live_model: false,
      support_root: { path: support, explicit_pinned: requestedSupport !== undefined, fixture_created: true },
      schema_violations: allClients.flatMap((client) => client.violations).length,
      cli: { actual_daemon: true, assertions: cliAssertions, children: cliChildren.map((row) => ({ first_birth: row.identity, result: row.result, settled: row.settled })),
        original_births_absent: cliAbsent, final_birth_audit: cliAudit },
      cleanup: { endpoint, natives, providers, native_absent: nativeAbsent, providers_absent: providersAbsent,
        final_native_birth_audit: nativeAudit, final_provider_birth_audit: providerAudit, errors: cleanupErrors } };
    await stage("diagnostic-output", () => t.diagnostic(JSON.stringify(diagnostics)));
    await stage("durable-proof-output", () => {
      if (process.env.KAIROS_LAUNCH_USAGE_EVIDENCE_DIR) writeFileSync(join(process.env.KAIROS_LAUNCH_USAGE_EVIDENCE_DIR, "launch-usage-proof.json"), JSON.stringify(diagnostics, null, 2), { mode: 0o600 });
    });
    // Keep failed evidence in place. Every signal and final audit above was attempted first.
    assert.equal(cleanupErrors.length, 0, JSON.stringify(cleanupErrors));
    assert.equal(cliAbsent, true); assert.equal(nativeAbsent, true); assert.equal(providersAbsent, true);
    files.cleanup(); rmSync(support, { recursive: true, force: true });
  });
  writeFileSync(provider, String.raw`#!${node}
${authenticatedStatusDriverSource()}
import { appendFileSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
if (process.argv.includes('--version')) { console.log('codex-cli 0.165.0'); process.exit(0); }
if (!process.env.TERM || process.env.PWD !== process.cwd()) throw new Error('native environment contract');
const epoch = Number(process.env.KAIROS_RUNTIME_EPOCH);
appendFileSync(${JSON.stringify(providerBirthsPath)}, JSON.stringify({ pid: process.pid, session_id: process.env.KAIROS_SESSION_ID, epoch }) + '\n', { mode: 0o600 });
const input = process.argv.find((arg) => arg.startsWith('developer_instructions='));
const text = input ? JSON.parse(input.slice(input.indexOf('=') + 1)) : '';
const fromFile = process.env.KAIROS_CONTEXT_FILE ? readFileSync(process.env.KAIROS_CONTEXT_FILE, 'utf8') : '';
if (text !== fromFile) throw new Error('provider config did not consume selected context');
const at = process.argv.indexOf('resume');
const resumed = at < 0 ? null : process.argv[at + 1];
if (resumed !== null && resumed !== ${JSON.stringify(conversation)}) throw new Error('wrong known conversation resume');
const path = ${JSON.stringify(support)} + '/provider-' + epoch + '.json';
const base = { pid: process.pid, epoch, cwd: realpathSync(process.cwd()), characters: [...text].length, utf16_characters: text.length, resumed };
let sequence = 0;
const save = (phase) => { writeFileSync(path + '.tmp', JSON.stringify({ ...base, phase, sequence }), { mode: 0o600 }); renameSync(path + '.tmp', path); };
save('ready'); console.log('USAGE_PROVIDER_READY');
for await (const event of createInterface({ input: process.stdin })) {
  await reportKairosFixtureStatus(event, ${JSON.stringify(conversation)});
  sequence += 1;
  save(event); console.log('USAGE_HOOK_DONE');
}
`, { mode: 0o700 });
  // Explicit SHIPPED schema, no pending migration-copy helper. Root SQL promotion is a prerequisite.
  store = await openIdentityStore({ supportDir: support, migrationsDir: SHIPPED, modules: [LAUNCH_HANDLER_MODULE] });
  const project = await store.run("project.create", { name: "Automatic launch usage seam" });
  const repository = await store.run("project.add_repository", { project_id: project.project_id, repository: { machine_id: "fixture", common_dir: repo.commonDir, primary_path: repo.primary } });
  const task = await store.run("task.create", { project_id: project.project_id, title: "Automatic launch and status analytics" });
  await store.close({ keep: true }); store = null;
  const contextPaths = [join(support, "user", "data.md"), join(support, "projects", project.project_id, "data.md"), join(support, "tasks", task.key, "data.md")];
  for (const path of contextPaths) { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, Array.from({ length: 100 }, (_, i) => `- ${canary} fact ${i}`).join("\n")); }
  // KAI-124: the daemon's composition: the Kairos brief (same length for any agent UUID), then the selected block.
  const expected = await withDevelopmentContract(createLaunchContextSource({ support }), () => null, { support })({ task_id: task.task_id, agent_id: uuidv7(), project_id: project.project_id, task_key: task.key });
  assert.equal(expected.metadata_kind, "selector"); assert.ok(expected.selected.reduce((sum, row) => sum + row.count, 0) > 0);
  assert.ok(expected.excluded.reduce((sum, row) => sum + row.count, 0) > 0);
  const start = async (startImplementation = startDaemon) => {
    instances += 1;
    daemon = await startImplementation({ support, supportOverridden: true, version: "launch-usage-seam", hostBin: native, strictKsp: true, echo: (line) => {
      const row = JSON.parse(line); traces.push(row);
      if (row.event === "host.start" && !natives.some((entry) => entry.pid === row.pid)) { natives.push({ pid: row.pid, started: birth(row.pid), executable: native, endpoint }); identities(); }
    } });
    const client = await ksp.KspClient.connect(socketPath(support), { strict: true }); clients.push(client); allClients.push(client);
    assert.equal((await client.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "cli", capabilities: ["terminal.stream", "event.push"] })).ok, true);
    return client;
  };
  let client = await start();
  const request = async (type, body) => { const response = await client.request(type, body); assert.equal(response.ok, true, JSON.stringify(response.error)); return response.body; };
  reader = openReaderDatabase({ supportDir: support });
  const all = (sql, ...params) => reader.prepare(sql).all(...params);
  const get = (sql, ...params) => reader.prepare(sql).get(...params);
  const db = { get, all };
  assert.ok(get("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'hook_token_hash'"), "root shipped token migration required");
  assert.ok(get("SELECT 1 FROM sqlite_master WHERE name = 'usage_events'"), "real analytics storage required");
  const body = { command_id: uuidv7(), task_id: task.task_id, agent_id: null, repository_id: repository.repository_id, provider: "codex",
    provider_options: { binary: provider, codex_home: home, argv: ["-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true"] }, cols: 80, rows: 24 };
  const { EXIT } = await import(new URL("../../../apps/cli/dist/index.js", import.meta.url).href);
  const primaryArgs = ["session", "create", "--task", task.task_id, "--repository", repository.repository_id, "--provider", "codex", "--binary", provider,
    "--codex-home", home, "--cols", "80", "--rows", "24", "--command-id", body.command_id, "--json", "--", ...body.provider_options.argv];
  const launched = await cli("primary-create", primaryArgs);
  assert.equal(launched.code, EXIT.ok, launched.stderr); assert.equal(launched.stderr, "");
  const created = JSON.parse(launched.stdout);
  assert.equal(created.command_id, body.command_id); assert.equal(created.status, "done"); assert.equal(created.journaled, true);
  assert.equal(created.attempts, 1); assert.equal(created.response.ok, true); assert.deepEqual(created.receipt_problems, []);
  assert.equal(created.receipt.type, "session.create"); assert.equal(created.receipt.command_id, body.command_id);
  assert.equal(created.receipt.input_hash, created.input_hash); assert.equal(created.receipt.replayed, false);
  const first = created.response.body; assert.deepEqual(first.receipt, created.receipt);
  const journalBytes = () => readFileSync(join(support, "cli", "commands", `${body.command_id}.json`));
  const journal = JSON.parse(journalBytes().toString("utf8"));
  const { command_id: initialCommandId, ...requestWithoutId } = body;
  assert.equal(initialCommandId, created.command_id); assert.deepEqual(journal.body, requestWithoutId);
  assert.equal(journal.status, "done"); assert.equal(journal.type, "session.create"); assert.equal(journal.input_hash, created.input_hash);
  assert.deepEqual(journal.response.body.receipt, created.receipt); assert.equal(journal.attempts.length, 1);
  const originalReceiptRows = all("SELECT command_id, command_type, input_hash, client_role, result_json, committed_at FROM command_receipts WHERE command_id = ?", body.command_id);
  assert.equal(originalReceiptRows.length, 1); assert.equal(originalReceiptRows[0].client_role, "cli");
  cliAssertions.primary_create = true;
  await waitFor(() => proof(1)?.phase === "ready"); addProvider(proof(1));
  assert.equal(providerBirths().length, 1);
  assert.equal(hostEffects().filter((row) => row.event === "spawn").length, 1);
  assert.equal(proof(1).characters, expected.characters); assert.ok(proof(1).utf16_characters > proof(1).characters);
  const effects = () => ({
    sessions: all("SELECT * FROM sessions ORDER BY id"), agents: all("SELECT * FROM agents WHERE task_id = ? ORDER BY id", task.task_id),
    workspaces: all("SELECT * FROM workspaces WHERE task_id = ? ORDER BY id", task.task_id), operations: all("SELECT * FROM operations WHERE task_id = ? ORDER BY id", task.task_id),
    runtime_events: all("SELECT * FROM events WHERE aggregate_id = ? ORDER BY seq", first.session_id),
    receipt: all("SELECT command_id, command_type, input_hash, client_role, result_json, committed_at FROM command_receipts WHERE command_id = ?", body.command_id),
    host_mutations: hostEffects(), provider_births: providerBirths(),
  });
  const beforeReplay = effects();
  const replayText = await cli("text-replay", ["retry", body.command_id]);
  assert.equal(replayText.code, EXIT.ok, replayText.stderr); assert.equal(replayText.stderr, "");
  assert.ok(replayText.stdout.includes(`\nreceipt\n  command_id  ${body.command_id}\n`));
  assert.ok(replayText.stdout.includes(`  input_hash  ${created.input_hash}\n`));
  assert.ok(replayText.stdout.includes("  replayed    yes: kairosd returned the stored outcome; nothing ran again\n"));
  assert.match(replayText.stdout, /^  attempts    1$/m);
  assert.deepEqual(effects(), beforeReplay, "actual CLI replay preserves real SQL receipt/runtime and native/provider effects");
  cliAssertions.text_replay = true;
  // Retry legitimately updates its journal. Freeze bytes AFTER retry, before either conflict.
  const afterReplayJournal = journalBytes();
  const changedBody = primaryArgs.filter((arg) => arg !== "--json"); changedBody[changedBody.indexOf("--cols") + 1] = "81";
  const conflictProbes = [
    { label: "conflict-body", key: "conflict_body", args: changedBody },
    { label: "conflict-type", key: "conflict_type", args: ["session", "terminate", first.session_id, "--epoch", "1", "--command-id", body.command_id] },
  ];
  for (const probe of conflictProbes) {
    const beforeConflict = effects(); const refused = await cli(probe.label, probe.args);
    assert.equal(refused.code, EXIT.refused, refused.stderr); assert.equal(refused.stdout, "");
    assert.match(refused.stderr, /E_IDEMPOTENCY_CONFLICT/);
    assert.ok(refused.stderr.includes(`\nreceipt\n  command_id  ${body.command_id}\n`)); assert.match(refused.stderr, /^  attempts    1$/m);
    assert.deepEqual(journalBytes(), afterReplayJournal); assert.deepEqual(effects(), beforeConflict);
    assert.deepEqual(effects().receipt, originalReceiptRows, "conflict cannot replace the authoritative original receipt");
    cliAssertions[probe.key] = true;
  }
  const descriptor = (epoch) => JSON.parse(get("SELECT recovery_payload FROM operations WHERE resource_id = ? AND kind IN ('session.spawn','session.resume') AND json_extract(recovery_payload, '$.runtime_epoch') = ?", first.session_id, epoch).recovery_payload).launch.usage;
  const firstUsage = descriptor(1); assert.equal(firstUsage.eligible, true);
  const rowsFor = (runtimeId) => all("SELECT * FROM usage_events WHERE run_id = ? ORDER BY component", runtimeId);
  await waitFor(() => rowsFor(firstUsage.manifest.runtime_id).length === 2);
  const firstRows = rowsFor(firstUsage.manifest.runtime_id);
  // M10 section 3: chars/4, rounded half up.
  const assertPair = (rows, usage, context) => {
    const manifest = usage.manifest;
    assert.deepEqual(rows.map((row) => row.component), ["agent_launch", "scoped_context"]);
    assert.deepEqual(rows.map((row) => row.id), [manifest.agent_launch_event_id, manifest.scoped_context_event_id]);
    for (const row of rows) {
      assert.match(row.id, UUID_V7_PATTERN); assert.equal(row.revision, 1); assert.equal(row.ts, manifest.ts);
      assert.equal(row.task_id, task.task_id); assert.equal(row.run_id, manifest.runtime_id); assert.equal(row.provider, "codex"); assert.equal(row.model, null);
      assert.equal(row.characters, context.characters); assert.equal(row.estimate_method, "chars/4"); assert.equal(row.estimated_input_tokens, Math.round(context.characters / 4));
      for (const key of ["actual_input_tokens", "actual_output_tokens", "actual_total_tokens", "cached_input_tokens"]) assert.equal(row[key], null);
    }
    assert.equal(manifest.provider_version, "0.165.0");
    assert.deepEqual(JSON.parse(rows[0].component_detail_json), { prompt_coverage: "kairos_provided_only", whole_provider_prompt_characters: null });
    assert.deepEqual(JSON.parse(rows[1].component_detail_json), { x_tokens: context.x_tokens, cap_tokens: context.cap_tokens,
      selected_facts: context.selected.reduce((sum, row) => sum + row.count, 0), excluded_facts: context.excluded.reduce((sum, row) => sum + row.count, 0), context_metadata: "selector" });
  };
  assertPair(firstRows, firstUsage, expected);
  for (const component of ["agent_launch", "scoped_context"]) {
    const aggregate = await request("usage.query", { group_by: ["task"], from: 0, to: Date.now() + 1, filter: { task_id: task.task_id, component } });
    assert.equal(aggregate.rows.length, 1); assert.equal(aggregate.rows[0].estimated_input_tokens, Math.round(expected.characters / 4));
    assert.equal(aggregate.rows[0].reported_total_tokens, null);
    if (component === "agent_launch") assert.ok(aggregate.data_quality.some((note) => note.includes("Kairos-provided input only") && note.includes("lengths are unknown")));
  }
  // Sole actual status-driver location. Hook commands execute in the real provider with the
  // minted runtime token; public CLI feedback returns only{}, SQL audits stored metadata.
  let inputSequence = 0; let lease;
  const attach = async (epoch) => {
    inputSequence = 0;
    await request("session.attach", { session_id: first.session_id, runtime_epoch: epoch, after_seq: null, view_id: "usage-seam" });
    lease = await request("lease.acquire", { session_id: first.session_id, runtime_epoch: epoch, view_id: "usage-seam", takeover: false });
  };
  const hook = async (event, epoch, expectedState) => {
    const previous = proof(epoch).sequence;
    client.input({ session_id: first.session_id, runtime_epoch: epoch }, ++inputSequence, lease.lease_gen, `${event}\n`);
    await waitFor(() => proof(epoch)?.sequence > previous && proof(epoch)?.phase === event);
    await waitFor(async () => (await request("agent.get", { agent_id: first.agent_id })).agent.status?.state === expectedState);
  };
  await attach(1); await hook("Stop", 1, "waiting_input");
  const shown = (await request("agent.get", { agent_id: first.agent_id })).agent.status;
  assert.equal(shown.source, "hook");
  await waitFor(() => all("SELECT * FROM status_samples WHERE agent_id = ? AND session_id = ? AND runtime_epoch = 1", first.agent_id, first.session_id).length > 0);
  const beforeMarks = all("SELECT id FROM status_feedback");
  await hook("PreToolUse", 1, "running");
  const current = (await request("agent.get", { agent_id: first.agent_id })).agent.status;
  assert.notEqual(current.state, shown.state);
  const feedbackCursor = get("SELECT id FROM observations WHERE agent_id = ? AND json_extract(payload_json, '$.session_id') = ? AND json_extract(payload_json, '$.runtime_epoch') = 1 ORDER BY rowid DESC LIMIT 1", first.agent_id, first.session_id).id;
  assert.deepEqual(await request("status.feedback", { agent_id: first.agent_id, verdict: "wrong", correct: "running", note: "fixture shown view precedes receipt", surface: "cli", shown }), {});
  const marks = all("SELECT * FROM status_feedback WHERE id NOT IN (SELECT value FROM json_each(?))", JSON.stringify(beforeMarks.map((row) => row.id)));
  assert.equal(marks.length, 1); const mark = marks[0];
  assert.deepEqual(JSON.parse(mark.shown_view_json), shown); assert.equal(mark.shown_arm, "control");
  assert.equal(JSON.parse(mark.arms_json).control.state, "running"); assert.equal(mark.provider_version, "0.165.0");
  assert.equal(mark.observation_cursor, feedbackCursor);
  assert.equal(mark.agent_id, first.agent_id); assert.equal(mark.task_id, task.task_id); assert.equal(mark.session_id, first.session_id); assert.equal(mark.runtime_epoch, 1);
  await hook("Stop", 1, "waiting_input");
  await hook("Stop", 1, "waiting_input"); // Timestamp/cursor refresh only; no new tuple.
  assert.ok(get("SELECT 1 FROM observations WHERE id = ? AND json_extract(payload_json, '$.session_id') = ? AND json_extract(payload_json, '$.runtime_epoch') = 1", mark.observation_cursor, first.session_id));
  assert.deepEqual(rowsFor(firstUsage.manifest.runtime_id), firstRows);
  // Change every source before coordinator restart. Adoption reoffers persisted original counts.
  for (const path of contextPaths) writeFileSync(path, "");
  await stopDaemon();
  const firstSamples = all("SELECT * FROM status_samples WHERE agent_id = ? AND runtime_epoch = 1 ORDER BY rowid", first.agent_id);
  const tuples = firstSamples.map((row) => JSON.parse(row.arms_json).control);
  const states = tuples.map((row) => row.state);
  assert.deepEqual(states.slice(-3), ["waiting_input", "running", "waiting_input"], "A-B-A persists; repeated waiting refresh adds no row");
  for (let i = 1; i < tuples.length; i += 1) assert.notDeepEqual(tuples[i], tuples[i - 1], "same-generation adjacent tuple dedup");
  // Hooks above establish status only. Seed the known conversation through the canonical writer
  // while the coordinator is stopped; this workflow makes no initial identity-discovery claim.
  assert.equal(daemon, null);
  store = await openIdentityStore({ supportDir: support, migrationsDir: SHIPPED, modules: [LAUNCH_HANDLER_MODULE] });
  try {
    assert.equal((await store.query("agent.get", { agent_id: first.agent_id })).provider_session_id, null);
    assert.deepEqual(await store.run("agent.bind_provider_identity", { agent_id: first.agent_id, provider_session_id: conversation }),
      { agent_id: first.agent_id, provider_session_id: conversation, bound: true, conflict: null });
    assert.deepEqual(await store.all("SELECT provider_session_id FROM agents WHERE id = ?", first.agent_id), [{ provider_session_id: conversation }]);
    knownConversationSeededAtPlannedRestart = true;
  } finally {
    await store.close({ keep: true }); store = null;
  }
  client = await start();
  assert.equal((await request("agent.get", { agent_id: first.agent_id })).agent.provider_session_id, conversation);
  assert.deepEqual(effects().receipt, originalReceiptRows);
  assert.deepEqual(providerBirths(), beforeReplay.provider_births);
  assert.deepEqual(descriptor(1), firstUsage); assert.deepEqual(rowsFor(firstUsage.manifest.runtime_id), firstRows);
  await request("session.terminate", { command_id: uuidv7(), session_id: first.session_id, runtime_epoch: 1, grace_ms: 237 });
  await waitFor(() => !alive(proof(1).pid));
  await waitFor(async () => (await request("agent.get", { agent_id: first.agent_id })).agent.runtime === null);
  const empty = await createLaunchContextSource({ support })({ task_id: task.task_id, agent_id: first.agent_id, project_id: project.project_id, task_key: task.key });
  assert.equal(empty.characters, 0); assert.equal(empty.selected.reduce((sum, row) => sum + row.count, 0), 0); assert.equal(empty.excluded.reduce((sum, row) => sum + row.count, 0), 0);
  const resumeBody = { command_id: uuidv7(), session_id: first.session_id };
  const resumed = await request("session.resume", resumeBody); assert.equal(resumed.runtime_epoch, 2); assert.equal(resumed.receipt.replayed, false);
  await waitFor(() => proof(2)?.phase === "ready"); addProvider(proof(2));
  assert.equal(proof(2).resumed, conversation); assert.equal(proof(2).characters, 0);
  const oldRef = { task_id: task.task_id, agent_id: first.agent_id, session_id: first.session_id, runtime_id: firstUsage.manifest.runtime_id, runtime_epoch: 1 };
  assert.deepEqual(launchQueries["launch.recorded_version"](db, oldRef), { ...oldRef, provider: "codex", version: "0.165.0" }, "historical capture uses its exact persisted version after resume");
  assert.equal(launchQueries["launch.recorded_version"](db, { ...oldRef, provider: "generic" }), null);
  const secondUsage = descriptor(2); assert.notEqual(secondUsage.manifest.runtime_id, firstUsage.manifest.runtime_id);
  assert.notEqual(secondUsage.manifest.agent_launch_event_id, firstUsage.manifest.agent_launch_event_id);
  await waitFor(() => rowsFor(secondUsage.manifest.runtime_id).length === 2); assertPair(rowsFor(secondUsage.manifest.runtime_id), secondUsage, empty);
  assert.deepEqual(await request("session.resume", resumeBody), { ...resumed, receipt: { ...resumed.receipt, replayed: true } });
  assert.deepEqual(rowsFor(firstUsage.manifest.runtime_id), firstRows);
  await attach(2); await hook("Stop", 2, "waiting_input");
  await waitFor(() => all("SELECT * FROM status_samples WHERE agent_id = ? AND runtime_epoch = 2", first.agent_id).length > 0);
  await request("session.terminate", { command_id: uuidv7(), session_id: first.session_id, runtime_epoch: 2, grace_ms: 237 });
  await waitFor(() => !alive(proof(2).pid));
  const rejected = await client.request("session.create", { ...body, command_id: uuidv7(), provider: "generic",
    provider_options: { argv: [join(files.dir, "deliberately-absent-provider")] } });
  assert.equal(rejected.ok, false); assert.equal(rejected.error.code, "E_SPAWN_FAILED");
  const failed = all("SELECT resource_id, recovery_payload FROM operations WHERE kind = 'session.spawn' AND resource_id != ?", first.session_id);
  assert.equal(failed.length, 1);
  const failedUsage = JSON.parse(failed[0].recovery_payload).launch.usage;
  assert.equal(failedUsage.eligible, false); assert.deepEqual(rowsFor(failedUsage.manifest.runtime_id), []);
  assert.equal(all("SELECT * FROM usage_events").length, 4);
  const failedSession = get("SELECT id AS session_id, state, remediation FROM sessions WHERE id = ?", failed[0].resource_id);
  assert.equal(failedSession.state, "failed"); assert.equal(typeof failedSession.remediation, "string"); assert.ok(failedSession.remediation.trim().length > 0);
  const beforeList = effects();
  const failedText = await cli("failed-session-list", ["session", "list", "--state", "failed"]);
  assert.equal(failedText.code, EXIT.ok, failedText.stderr); assert.equal(failedText.stderr, "");
  const lines = failedText.stdout.trimEnd().split("\n");
  const identified = lines.map((line, index) => ({ line, index })).filter(({ line }) => line.startsWith(`${failedSession.session_id}  `));
  assert.equal(identified.length, 1); const failedLine = identified[0];
  assert.ok(failedLine.line.trim().length > 0); assert.match(failedLine.line, /\bfailed\b/);
  assert.equal(lines[failedLine.index + 1], `    remediation: ${failedSession.remediation}`, "real failed remediation remains verbatim");
  assert.deepEqual(effects(), beforeList); cliAssertions.failed_session_text = true;
  await stopDaemon();
  // Private disposable image only: omit its optional analytics SERVICE module, preserving
  // every original source/package and the already-running reviewed native host.
  const dist = fileURLToPath(new URL("../dist/", import.meta.url));
  const image = join(files.dir, "analytics-absent-image");
  const originalUsage = join(dist, "usage.js");
  const hash = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
  const originalUsageHash = hash(originalUsage);
  cpSync(dist, image, { recursive: true });
  writeFileSync(join(image, "package.json"), JSON.stringify({ type: "module" }));
  symlinkSync(fileURLToPath(new URL("../node_modules/", import.meta.url)), join(image, "node_modules"));
  rmSync(join(image, "usage.js"));
  assert.ok(!existsSync(join(image, "usage.js"))); assert.equal(hash(originalUsage), originalUsageHash);
  const privateDaemon = await import(pathToFileURL(join(image, "daemon.js")).href);
  const unavailableTraceMark = traces.length;
  client = await start(privateDaemon.startDaemon);
  assert.ok(traces.slice(unavailableTraceMark).some((row) => row.event === "analytics.unavailable"));
  const absentResume = await request("session.resume", { command_id: uuidv7(), session_id: first.session_id });
  assert.equal(absentResume.runtime_epoch, 3); assert.equal(absentResume.receipt.replayed, false);
  await waitFor(() => proof(3)?.phase === "ready"); addProvider(proof(3));
  assert.equal(proof(3).resumed, conversation); assert.equal(proof(3).characters, 0);
  const thirdUsage = descriptor(3); assert.equal(thirdUsage.eligible, true);
  assert.deepEqual(rowsFor(thirdUsage.manifest.runtime_id), []);
  await attach(3); await hook("Stop", 3, "waiting_input");
  const unavailableQuery = await client.request("usage.query", { group_by: ["task"], from: 0, to: Date.now() + 1, filter: { task_id: task.task_id } });
  assert.equal(unavailableQuery.ok, false); assert.equal(unavailableQuery.error.code, "E_INTERNAL");
  await request("session.terminate", { command_id: uuidv7(), session_id: first.session_id, runtime_epoch: 3, grace_ms: 237 });
  await waitFor(() => !alive(proof(3).pid));
  assert.deepEqual(rowsFor(thirdUsage.manifest.runtime_id), []); assert.equal(all("SELECT * FROM usage_events").length, 4);
  assert.equal(hash(originalUsage), originalUsageHash, "private omission never mutates the original compiled service");
  // Every telemetry representation is length-only. Benign explicit user note is separate.
  const telemetry = JSON.stringify({ usage: all("SELECT * FROM usage_events"), samples: all("SELECT * FROM status_samples"), marks: all("SELECT * FROM status_feedback") });
  for (const forbidden of [canary, provider, home, support, "KAIROS_REPORT_TOKEN", "KAIROS_HOOK_TOKEN"]) assert.ok(!telemetry.includes(forbidden));
  assert.ok(!JSON.stringify(traces).includes(canary));
  assert.equal(get("SELECT COUNT(*) AS n FROM operations WHERE kind IN ('session.spawn','session.resume') AND resource_id = ?", first.session_id).n, 3);
  assert.deepEqual(allClients.flatMap((entry) => entry.violations), []);
  assert.equal(cliChildren.length, 5); assert.ok(Object.values(cliAssertions).every((value) => value === true));
  assert.equal(providerBirths().length, 3); assert.equal(new Set(providerBirths().map((row) => row.pid)).size, 3);
  complete = true;
});

// Explicit targeted fault control: actual UsageService/default queue + real SQLite workers,
// scripted in-memory host. This is not another native/daemon proof or an OS disk-full claim.
test("launch usage faults: default-capacity queue, analytics rejection, disabled and unavailable ports preserve core receipt", async (t) => {
  const { ANALYTICS_HANDLER_MODULE, TELEMETRY_LIMITS } = await import("@kairos/analytics");
  const { UsageService } = await import("../dist/usage.js");
  const { createUsageAnalyticsAdapter } = await import("../dist/usage-adapter.js");
  const entered = deferred(); const gate = deferred(); let service; let originalService; let fault = "hold"; let enabled = true;
  const drops = [];
  t.after(async () => { gate.resolve(); await originalService?.close(); });
  const f = await storageFixture(t, { modules: [ANALYTICS_HANDLER_MODULE], usageFactory: (store) => {
    const forwarding = {
      query: (...args) => store.storage.query(...args),
      apply: async (name, args) => {
        if (name === "usage.append_batch" || name === "status.samples.append_batch") {
          if (fault === "hold") { entered.resolve(); await gate.promise; }
          if (fault === "reject") throw Object.assign(new Error("injected analytics write failure"), { code: "S_IO" });
        }
        return store.storage.apply(name, args);
      },
    };
    service = new UsageService(forwarding, { newId: uuidv7, expiryJobMs: 0 }); originalService = service;
    return createUsageAnalyticsAdapter({ current: () => service, enabled: () => enabled, dropped: (...args) => drops.push(args) });
  } });
  assert.deepEqual(TELEMETRY_LIMITS, { capacity: 10_000, batchRows: 200, batchMs: 250 });
  // Synthetic prefill is fault setup, never credited as automatic launch events.
  const prefill = [];
  for (let i = 0; i < TELEMETRY_LIMITS.batchRows + TELEMETRY_LIMITS.capacity; i += 1) {
    const id = uuidv7(); prefill.push(id);
    service.record({ id, ts: Date.now(), source: "fixture_prefill", component: "agent_launch", task_id: f.seeded.task_id, characters: 0 });
  }
  try {
    await entered.promise;
    assert.equal(service.usage.depth, 10_000);
    const body = createBody(f.seeded); const made = await f.runtime.pipeline.create(body);
    assert.equal(made.receipt.replayed, false); assert.equal(f.host.spawns.length, 1);
    assert.equal((await f.store.all("SELECT * FROM command_receipts WHERE command_id = ?", body.command_id)).length, 1, "core writer commits while only analytics forwarding is held");
    assert.equal(service.counters.usage_events.overflow, 2); assert.equal(service.usage.depth, 10_000);
    assert.equal((await f.store.all("SELECT * FROM usage_events")).length, 0);
    fault = "pass"; gate.resolve(); await service.usage.flush();
    const usage = await f.descriptor(made);
    assert.equal((await f.store.all("SELECT * FROM usage_events WHERE run_id = ?", usage.manifest.runtime_id)).length, 2);
    assert.equal((await f.store.all("SELECT * FROM usage_events WHERE id IN (?, ?)", prefill[200], prefill[201])).length, 0, "overflow drops oldest queued rows");
    fault = "reject";
    const failingBody = createBody(f.seeded); const afterFailure = await f.runtime.pipeline.create(failingBody);
    await service.usage.flush(); assert.equal(service.counters.usage_events.write_failed, 2);
    assert.equal(afterFailure.receipt.replayed, false); assert.equal(f.host.spawns.length, 2);
    assert.equal((await f.store.all("SELECT * FROM command_receipts WHERE command_id = ?", failingBody.command_id)).length, 1);
    enabled = false;
    const disabled = await f.runtime.pipeline.create(createBody(f.seeded)); assert.equal(disabled.receipt.replayed, false);
    assert.equal(f.options.usage.counters.usage_events.disabled, 2);
    const saved = service; service = null;
    enabled = true;
    const unavailableEnabled = await f.runtime.pipeline.create(createBody(f.seeded)); assert.equal(unavailableEnabled.receipt.replayed, false);
    assert.equal(f.options.usage.counters.usage_events.unavailable, 2); service = saved;
    assert.equal(drops.some(([, , reason]) => reason === "unavailable"), true);
    assert.equal(f.host.spawns.length, 4);
  } finally { gate.resolve(); }
});
