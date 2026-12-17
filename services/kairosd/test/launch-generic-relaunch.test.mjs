// Explicit generic relaunch uses the real journal/Git path, never a fabricated conversation.
// The host port is controlled here; the installed CLI continuity workflow supplies actual PTY proof.
import assert from "node:assert/strict";
import { test } from "node:test";
import { genericAdapter, RELAUNCH_LABEL, unknownEntry } from "@kairos/providers";
import { uuidv7 } from "@kairos/storage";
import { resumeMode } from "../dist/launch/lifecycle-module.js";
import { adapterBinding } from "../dist/launch/runtime.js";
import { inputHash } from "../dist/state.js";
import { createBody, fakeHost, kspCode, makePipeline, makeRepo, openLaunchStore, scratch, seedRepo } from "./launch-helpers.mjs";

const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const row = async (store, id) => (await store.all("SELECT * FROM sessions WHERE id = ?", id))[0];
const resumeBody = (created) => ({ command_id: uuidv7(), session_id: created.session_id });
const commandMeta = (body) => ({ command_id: body.command_id, command_type: "session.resume", input_hash: inputHash(body), client_role: "cli" });

async function fixture(t, { host = fakeHost() } = {}) {
  const store = await openLaunchStore(); t.after(() => store.close());
  const files = scratch("kairos-generic-relaunch-"); t.after(files.cleanup);
  const seeded = await seedRepo(store, makeRepo(files.dir));
  const options = { host, providers: { generic: adapterBinding(genericAdapter) } };
  const runtime = makePipeline(store, options);
  const create = createBody(seeded, { provider_options: { argv: ["/bin/sh", "-c", "printf generic-relaunch; exec cat"] } });
  const created = await runtime.pipeline.create(create, "cli");
  const lost = async ({ hostStillLists = false } = {}) => {
    await store.apply("session.trigger", { session_id: created.session_id, runtime_epoch: 1, trigger: { kind: "host_lost" } });
    if (!hostStillLists) host.running.clear();
  };
  return { store, host, options, ...runtime, seeded, create, created, lost };
}

async function unchangedRefusal(f, action, expected) {
  const before = {
    sessions: await f.store.all("SELECT * FROM sessions ORDER BY id"),
    operations: await f.store.all("SELECT * FROM operations ORDER BY id"),
    receipts: await f.store.all("SELECT * FROM command_receipts ORDER BY command_id"),
    events: await f.store.all("SELECT * FROM events ORDER BY rowid"),
    spawns: f.host.spawns.length,
  };
  assert.equal(await action(), expected);
  assert.deepEqual(await f.store.all("SELECT * FROM sessions ORDER BY id"), before.sessions);
  assert.deepEqual(await f.store.all("SELECT * FROM operations ORDER BY id"), before.operations);
  assert.deepEqual(await f.store.all("SELECT * FROM command_receipts ORDER BY command_id"), before.receipts);
  assert.deepEqual(await f.store.all("SELECT * FROM events ORDER BY rowid"), before.events);
  assert.equal(f.host.spawns.length, before.spawns);
}

test("generic host loss keeps records; only explicit relaunch advances one labeled runtime", async (t) => {
  const f = await fixture(t);
  const before = await row(f.store, f.created.session_id);
  await f.lost();
  const ended = await row(f.store, before.id);
  assert.equal(ended.state, "sleeping"); assert.equal(ended.ended, "runtime_lost");
  await f.pipeline.recover();
  assert.equal(f.host.spawns.length, 1, "host loss and startup recovery do not respawn");
  assert.equal((await f.store.all("SELECT * FROM operations WHERE kind = 'session.resume'")).length, 0);
  assert.equal((await row(f.store, before.id)).epoch, 1);
  const body = resumeBody(f.created);
  const result = await f.pipeline.resume(body, "cli");
  assert.deepEqual(Object.keys(result).sort(), ["receipt", "relaunch_label", "runtime_epoch", "session_id"]);
  assert.equal(result.relaunch_label, RELAUNCH_LABEL); assert.equal(result.receipt.replayed, false);
  assert.equal(result.receipt.type, "session.resume"); assert.equal(result.runtime_epoch, 2);
  const after = await row(f.store, before.id);
  for (const field of ["id", "agent_id", "task_id", "workspace_id"]) assert.equal(after[field], before[field]);
  assert.notEqual(after.runtime_id, before.runtime_id); assert.equal(after.epoch, 2); assert.equal(after.state, "running");
  assert.equal((await f.store.query("agent.get", { agent_id: before.agent_id })).provider_session_id, null);
  assert.deepEqual(f.host.spawns[1].argv, f.host.spawns[0].argv);
  assert.equal(f.host.spawns[1].cwd, f.host.spawns[0].cwd);
  assert.notEqual(after.report_token_hash, before.report_token_hash);
  assert.equal(f.tokens.runtimeToken(before.report_token_hash), null);
  assert.equal(f.tokens.runtimeToken(after.report_token_hash).runtime_epoch, 2);
  const [operation] = await f.store.all("SELECT * FROM operations WHERE command_id = ?", body.command_id);
  assert.deepEqual([operation.kind, operation.phase, operation.parent_id, operation.client_role], ["session.resume", "applied", null, "cli"]);
  const payload = JSON.parse(operation.recovery_payload);
  assert.equal(payload.resume_mode, "relaunch"); assert.equal(payload.provider_session_id, null);
  assert.ok(payload.launch.notices.includes(RELAUNCH_LABEL));
  const [receipt] = await f.store.all("SELECT * FROM command_receipts WHERE command_id = ?", body.command_id);
  assert.equal(JSON.parse(receipt.result_json).relaunch_label, RELAUNCH_LABEL);
  assert.equal(receipt.client_role, "cli");
  const starts = await f.store.all("SELECT command_id, operation_id FROM events WHERE type = 'runtime.started' AND aggregate_id = ? AND json_extract(payload_json, '$.runtime_epoch') = 2", before.id);
  assert.deepEqual(starts, [{ command_id: null, operation_id: operation.id }], "exactly one intent names its operation before the terminal receipt");
  const terminal = await f.store.all("SELECT command_id, operation_id FROM events WHERE type = 'launch.finished' AND aggregate_id = ? AND operation_id = ?", before.id, operation.id);
  assert.deepEqual(terminal, [{ command_id: body.command_id, operation_id: operation.id }], "terminal event shares the committed original receipt");
  assert.equal(receipt.command_id, body.command_id);
  assert.equal(receipt.command_type, "session.resume");
  assert.equal((await f.store.all("SELECT * FROM sessions WHERE agent_id = ?", before.agent_id)).length, 1);
  assert.equal(f.host.spawns.length, 2);
  const durable = JSON.stringify(await f.store.all("SELECT * FROM operations")) + JSON.stringify(await f.store.all("SELECT * FROM events"));
  assert.ok(!durable.includes(f.host.spawns[1].env.KAIROS_REPORT_TOKEN));
});

test("generic relaunch receipt replay and conflicting bodies produce no new host effect", async (t) => {
  const f = await fixture(t); await f.lost();
  const body = resumeBody(f.created); const first = await f.pipeline.resume(body, "cli");
  const before = await row(f.store, f.created.session_id);
  const pipeline = makePipeline(f.store, { host: null, providers: { generic: { ...f.options.providers.generic,
    prepare() { assert.fail("completed replay must not prepare the provider"); } } } }).pipeline;
  assert.deepEqual(await pipeline.resume(body, "cli"), { ...first, receipt: { ...first.receipt, replayed: true } });
  await unchangedRefusal(f, () => kspCode(pipeline.resume({ ...body, session_id: uuidv7() }, "cli")), "E_IDEMPOTENCY_CONFLICT");
  await unchangedRefusal(f, () => kspCode(pipeline.create({ ...f.create, command_id: body.command_id }, "cli")), "E_IDEMPOTENCY_CONFLICT");
  assert.deepEqual(await row(f.store, before.id), before); assert.equal(f.host.spawns.length, 2);
});

test("generic active duplicates join one relaunch and keep the postcommit label", async (t) => {
  const entered = deferred(); const release = deferred(); const joinedRead = deferred();
  t.after(() => release.resolve());
  const host = fakeHost({ answer: async (_body, n) => {
    if (n === 2) { entered.resolve(); await release.promise; }
    return { ok: true, body: { state: "running" } };
  } });
  const f = await fixture(t, { host }); await f.lost();
  const storage = f.store.storage;
  const observed = { ...f.store, storage: {
    command: (...args) => storage.command(...args), apply: (...args) => storage.apply(...args),
    query: async (name, params) => {
      const result = await storage.query(name, params);
      if (name === "launch.by_command" && result !== null) setImmediate(joinedRead.resolve);
      return result;
    },
  } };
  const pipeline = makePipeline(observed, f.options).pipeline; const body = resumeBody(f.created);
  const first = pipeline.resume(body, "cli"); await entered.promise;
  const second = pipeline.resume(body, "cli"); await joinedRead.promise;
  assert.equal(await f.store.query("receipt.get", { command_id: body.command_id }), null, "no public label or success before terminal commit");
  assert.equal(host.spawns.length, 2); release.resolve();
  const [answer, joined] = await Promise.all([first, second]);
  assert.equal(answer.receipt.replayed, false); assert.equal(answer.relaunch_label, RELAUNCH_LABEL);
  assert.deepEqual(joined, { ...answer, receipt: { ...answer.receipt, replayed: true } });
  assert.equal((await f.store.all("SELECT * FROM operations WHERE command_id = ?", body.command_id)).length, 1);
  assert.equal(host.spawns.length, 2);
});

test("lost generic relaunch answer adopts exactly the landed generation and stored label", async (t) => {
  const host = fakeHost({ answer: (_body, n) => n === 2 ? "lost" : { ok: true, body: { state: "running" } } });
  const f = await fixture(t, { host }); await f.lost(); const body = resumeBody(f.created);
  assert.equal(await kspCode(f.pipeline.resume(body, "cli")), "E_HOST_LOST");
  const pipeline = makePipeline(f.store, { host, providers: { generic: { ...f.options.providers.generic,
    prepare() { assert.fail("adoption must use the persisted generation, never prepare or respawn"); } } } }).pipeline;
  const result = await pipeline.resume(body, "cli");
  assert.equal(result.runtime_epoch, 2); assert.equal(result.relaunch_label, RELAUNCH_LABEL); assert.equal(result.receipt.replayed, false);
  assert.deepEqual(await pipeline.resume(body, "cli"), { ...result, receipt: { ...result.receipt, replayed: true } });
  await pipeline.recover(); assert.equal(host.spawns.length, 2);
});

test("missing ambiguous generic generation fails without automatic relaunch or continuity claim", async (t) => {
  const host = fakeHost({ landed: false, answer: (_body, n) => n === 2 ? "lost" : { ok: true, body: { state: "running" } } });
  const f = await fixture(t, { host }); await f.lost(); const body = resumeBody(f.created);
  assert.equal(await kspCode(f.pipeline.resume(body, "cli")), "E_HOST_LOST");
  const pipeline = makePipeline(f.store, { host, providers: { generic: { ...f.options.providers.generic,
    prepare() { assert.fail("recovery must not spawn a substitute process"); } } } }).pipeline;
  assert.equal(await kspCode(pipeline.resume(body, "cli")), "E_SPAWN_FAILED");
  const failed = await row(f.store, f.created.session_id); assert.equal(failed.epoch, 2); assert.equal(failed.state, "failed"); assert.ok(failed.remediation);
  const [receipt] = await f.store.all("SELECT result_json FROM command_receipts WHERE command_id = ?", body.command_id);
  assert.equal(JSON.parse(receipt.result_json).relaunch_label, undefined);
  assert.equal((await f.store.query("agent.get", { agent_id: f.created.agent_id })).provider_session_id, null);
  assert.equal(await kspCode(pipeline.resume(body, "cli")), "E_SPAWN_FAILED"); assert.equal(host.spawns.length, 2);
});

test("generic live and still-hosted generations refuse before any durable relaunch intent", async (t) => {
  const f = await fixture(t);
  await unchangedRefusal(f, () => kspCode(f.pipeline.resume(resumeBody(f.created), "cli")), "E_RESUME_NOT_AVAILABLE");
  await f.lost({ hostStillLists: true });
  await unchangedRefusal(f, () => kspCode(f.pipeline.resume(resumeBody(f.created), "cli")), "E_RESUME_NOT_AVAILABLE");
});

test("generic relaunch preserves workspace, other-session and open-agent resource refusals", async (t) => {
  const f = await fixture(t); await f.lost(); const current = await row(f.store, f.created.session_id);
  await f.store.sql("UPDATE workspaces SET state = 'missing' WHERE id = ?", current.workspace_id);
  await unchangedRefusal(f, () => kspCode(f.pipeline.resume(resumeBody(f.created), "cli")), "E_WORKSPACE_UNAVAILABLE");
  await f.store.sql("UPDATE workspaces SET state = 'ready' WHERE id = ?", current.workspace_id);
  const other = uuidv7();
  await f.store.sql("INSERT INTO sessions (id, task_id, agent_id, workspace_id, runtime_id, epoch, state, created_at, updated_at) VALUES (?,?,?,?,?,1,'starting',1,1)", other, current.task_id, current.agent_id, current.workspace_id, uuidv7());
  await unchangedRefusal(f, () => kspCode(f.pipeline.resume(resumeBody(f.created), "cli")), "E_SPAWN_CONFLICT");
  await f.store.sql("DELETE FROM sessions WHERE id = ?", other);
  const open = uuidv7();
  await f.store.sql("INSERT INTO operations (id,kind,phase,resource_id,recovery_payload,created_at,updated_at) VALUES (?,'agent.launch','intended',?,'{}',1,1)", open, current.agent_id);
  await unchangedRefusal(f, () => kspCode(f.pipeline.resume(resumeBody(f.created), "cli")), "E_SPAWN_CONFLICT");
});

test("generic stale epoch, changed launch source and protocol epoch limit have no effects", async (t) => {
  const f = await fixture(t); await f.lost();
  const source = await f.store.query("launch.resume_source", { session_id: f.created.session_id });
  const refuseIntent = async (expected_epoch, source_operation_id) => {
    const body = resumeBody(f.created);
    try {
      await f.store.storage.command("launch.resume_intent", { session_id: body.session_id, expected_epoch, source_operation_id }, commandMeta(body));
    } catch (error) { return error.code; }
    return "resolved";
  };
  await unchangedRefusal(f, () => refuseIntent(2, source.source.operation_id), "E_RESUME_NOT_AVAILABLE");
  await unchangedRefusal(f, () => refuseIntent(1, uuidv7()), "E_RESUME_NOT_AVAILABLE");
  await f.store.sql("UPDATE sessions SET epoch = 4294967295 WHERE id = ?", f.created.session_id);
  await unchangedRefusal(f, () => kspCode(f.pipeline.resume(resumeBody(f.created), "cli")), "E_RESUME_NOT_AVAILABLE");
});

test("generic relaunch requires reviewed persisted capability and never downgrades full adapters", async (t) => {
  const f = await fixture(t); await f.lost();
  const source = await f.store.query("launch.resume_source", { session_id: f.created.session_id });
  const entry = source.source.manifest_entry;
  assert.equal(resumeMode(entry, "generic"), "relaunch");
  assert.equal(resumeMode({ ...entry, provider: "codex" }, "codex"), null, "generic PTY is never a full-adapter fallback");
  for (const altered of [null, unknownEntry("generic", null, "macos"), { ...entry, provider: "codex" }, { ...entry, adapter: "full" },
    { ...entry, resume: { ...entry.resume, supported: { ...entry.resume.supported, value: false } } },
    { ...entry, resume: { ...entry.resume, supported: { ...entry.resume.supported, state: "inferred" } } },
    { ...entry, resume: { ...entry.resume, by: { ...entry.resume.by, state: "inferred" } } },
    { ...entry, resume: { ...entry.resume, by: { ...entry.resume.by, value: "conversation_id" } } }]) {
    await f.store.sql("UPDATE operations SET recovery_payload = json_set(recovery_payload, '$.launch.manifest_entry', json(?)) WHERE id = ?", JSON.stringify(altered), source.source.operation_id);
    await unchangedRefusal(f, () => kspCode(f.pipeline.resume(resumeBody(f.created), "cli")), "E_RESUME_NOT_AVAILABLE");
  }
});

test("generic prepared capability cannot silently change after the relaunch intent", async (t) => {
  const f = await fixture(t); await f.lost();
  const pipeline = makePipeline(f.store, { host: f.host, providers: { generic: { ...f.options.providers.generic,
    prepare: async () => ({ entry: unknownEntry("generic", null, "macos"), version: null }) } } }).pipeline;
  const body = resumeBody(f.created);
  assert.equal(await kspCode(pipeline.resume(body, "cli")), "E_SPAWN_FAILED");
  const failed = await row(f.store, body.session_id); assert.equal(failed.epoch, 2); assert.equal(failed.state, "failed");
  assert.equal(f.host.spawns.length, 1, "unverified prepared adapter never reaches host spawn");
  assert.equal(await kspCode(pipeline.resume(body, "cli")), "E_SPAWN_FAILED");
});

test("an intended generic relaunch at restart fails with its receipt and never spawns", async (t) => {
  const f = await fixture(t); await f.lost();
  const source = await f.store.query("launch.resume_source", { session_id: f.created.session_id }); const body = resumeBody(f.created);
  await f.store.storage.command("launch.resume_intent", { session_id: body.session_id, expected_epoch: 1, source_operation_id: source.source.operation_id }, commandMeta(body));
  const [intended] = await f.store.all("SELECT phase, recovery_payload FROM operations WHERE command_id = ?", body.command_id);
  assert.equal(intended.phase, "intended"); assert.equal(JSON.parse(intended.recovery_payload).resume_mode, "relaunch");
  assert.equal((await row(f.store, body.session_id)).epoch, 2);
  const pipeline = makePipeline(f.store, { host: f.host, providers: { generic: { ...f.options.providers.generic,
    prepare() { assert.fail("startup must never prepare an intended relaunch"); } } } }).pipeline;
  await pipeline.recover();
  assert.equal(await kspCode(pipeline.resume(body, "cli")), "E_SPAWN_FAILED");
  assert.equal((await row(f.store, body.session_id)).state, "failed"); assert.equal(f.host.spawns.length, 1);
  assert.equal((await f.store.query("agent.get", { agent_id: f.created.agent_id })).provider_session_id, null);
});
