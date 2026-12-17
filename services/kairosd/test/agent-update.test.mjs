// KAI-091 lane 10: agent labels. session.create takes an optional title and description for a
// new agent, and agent.update renames or redescribes it over the real setup handlers and real
// storage workers, with task.update's rules (M8 section 5.1; M4 sections 7.3 and 9): expected
// revision, idempotent command_id replay, E_REVISION_CONFLICT, the no-op rule, and one
// agent.updated event in the same transaction. agent.get and task.get return the label.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { STORAGE_CODES, uuidv7 } from "@kairos/storage";
import { storageIdentity } from "../dist/identity/index.js";
import { HandlerRegistry } from "../dist/ksp/handlers.js";
import { registerIdentity, storageIdentitySource } from "../dist/ksp/identity.js";
import { registerSetup, storageSetupSource } from "../dist/ksp/setup.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { code, openIdentityStore, seed } from "./identity-helpers.mjs";

const human = { role: "desktop", readonly: false, binding: null };
const registry = ksp.kspRegistry();
const errorOf = (promise) => promise.then(() => assert.fail("expected a refusal"), (error) => error.error ?? error);

function wire(store) {
  const handlers = new HandlerRegistry();
  registerSetup(handlers, async () => storageSetupSource(store.storage, { machineId: "agent-update-test", gitPath: "/usr/bin/git", env: process.env }));
  // An empty status snapshot, so task.get carries its agent rows as the daemon's source does.
  const snapshot = async () => ({ status: null, status_runtime: null, attention: [], latest_completion: null });
  registerIdentity(handlers, async () => storageIdentitySource(storageIdentity(store.storage), STORAGE_CODES, snapshot), () => null);
  const call = (type, body, request = human) => handlers.get(type).handler(request, body);
  const mutation = (type, body, id = uuidv7(), request = human) => call(type, { ...body, command_id: id }, request);
  return { call, mutation };
}

async function fixture(t, label = {}) {
  const store = await openIdentityStore({ modules: [LAUNCH_HANDLER_MODULE] });
  t.after(() => store.close());
  const { task } = await seed(store);
  // The identity suites' session.create stand-in runs M8's createLaunchIntent unchanged.
  const launched = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "codex", ...label });
  return { store, task, agent_id: launched.agent_id, ...wire(store) };
}

function assertWire(type, body) {
  assert.equal(registry.validateBody(type, "response", body), null, `${type} response: ${JSON.stringify(registry.validateBody(type, "response", body))}`);
}

test("session.create stores a new agent's title and description; agent.get and task.get return them with the revision", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t, { title: "Fix login", description: "Reproduces the expired-token redirect." });
  const [row] = await f.store.all("SELECT title, description, revision FROM agents WHERE id = ?", f.agent_id);
  assert.deepEqual(row, { title: "Fix login", description: "Reproduces the expired-token redirect.", revision: 0 });
  const got = await f.call("agent.get", { agent_id: f.agent_id });
  assertWire("agent.get", got);
  assert.deepEqual([got.agent.title, got.agent.description, got.agent.revision], ["Fix login", "Reproduces the expired-token redirect.", 0]);
  const task = await f.call("task.get", { task_id: f.task.task_id });
  assertWire("task.get", task);
  assert.deepEqual(task.task.agents.map((a) => [a.agent_id, a.title, a.description, a.revision]), [[f.agent_id, "Fix login", "Reproduces the expired-token redirect.", 0]]);
  // Unnamed agents keep null labels (surfaces fall back to the short ID).
  const bare = await f.store.run("session.create", { task_id: f.task.task_id, agent_id: null, provider: "codex" });
  const plain = await f.call("agent.get", { agent_id: bare.agent_id });
  assertWire("agent.get", plain);
  assert.deepEqual([plain.agent.title, plain.agent.description], [null, null]);
});

test("session.create refuses an oversized or blank label before any write", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const before = (await f.store.all("SELECT * FROM agents")).length;
  for (const label of [{ title: "x".repeat(81) }, { title: "  " }, { description: "x".repeat(201) }, { title: 7 }]) {
    await assert.rejects(f.store.run("session.create", { task_id: f.task.task_id, agent_id: null, provider: "codex", ...label }), code("E_INVALID_ARGUMENT"), JSON.stringify(label).slice(0, 60));
  }
  assert.equal((await f.store.all("SELECT * FROM agents")).length, before);
  // Limits count code points, not UTF-16 units: 80 emoji is a valid title.
  const wide = await f.store.run("session.create", { task_id: f.task.task_id, agent_id: null, provider: "codex", title: "🙂".repeat(80) });
  assert.equal((await f.store.all("SELECT title FROM agents WHERE id = ?", wide.agent_id))[0].title, "🙂".repeat(80));
  assert.notEqual(registry.validateBody("session.create", "request", { command_id: uuidv7(), task_id: f.task.task_id, agent_id: null, provider: "codex", provider_options: {}, cols: 80, rows: 24, title: "x".repeat(81) }), null, "the schema bounds the title too");
});

test("agent.update renames, bumps the revision, and commits one agent.updated event with its receipt; replay returns the stored answer", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const id = uuidv7();
  const body = { agent_id: f.agent_id, expected_revision: 0, title: "Review diff", description: "Builds the Review mode diff." };
  const updated = await f.mutation("agent.update", body, id);
  assertWire("agent.update", updated);
  assert.deepEqual(Object.keys(updated).sort(), ["agent", "receipt"]);
  assert.deepEqual([updated.agent.agent_id, updated.agent.title, updated.agent.description, updated.agent.revision], [f.agent_id, "Review diff", "Builds the Review mode diff.", 1]);
  assert.equal(updated.receipt.type, "agent.update"); assert.equal(updated.receipt.replayed, false);
  assert.equal(updated.receipt.input_hash, ksp.inputHash(body));
  const events = await f.store.all("SELECT type, aggregate_type, aggregate_id, payload_json FROM events WHERE command_id = ?", id);
  assert.equal(events.length, 1);
  assert.deepEqual({ ...events[0], payload_json: JSON.parse(events[0].payload_json) }, {
    type: "agent.updated", aggregate_type: "agent", aggregate_id: f.agent_id,
    payload_json: { agent_id: f.agent_id, task_id: f.task.task_id, changed: { title: "Review diff", description: "Builds the Review mode diff." }, revision: 1, cause: "update" },
  });
  assert.equal((await f.call("agent.get", { agent_id: f.agent_id })).agent.title, "Review diff");

  // Same command_id: the stored answer, replayed, even though expected_revision 0 is now stale.
  assert.deepEqual(await f.mutation("agent.update", { ...body, ignored_unknown: 1 }, id), { ...updated, receipt: { ...updated.receipt, replayed: true } });
  assert.equal((await f.store.all("SELECT * FROM events WHERE command_id = ?", id)).length, 1);
  assert.equal((await f.store.all("SELECT revision FROM agents WHERE id = ?", f.agent_id))[0].revision, 1);
  assert.equal((await errorOf(f.mutation("agent.update", { ...body, title: "Other" }, id))).code, "E_IDEMPOTENCY_CONFLICT");

  // One field is enough, and null clears a label.
  const cleared = await f.mutation("agent.update", { agent_id: f.agent_id, expected_revision: 1, description: null });
  assert.deepEqual([cleared.agent.title, cleared.agent.description, cleared.agent.revision], ["Review diff", null, 2]);
  const [event] = await f.store.all("SELECT payload_json FROM events WHERE command_id = ?", cleared.receipt.command_id);
  assert.deepEqual(JSON.parse(event.payload_json).changed, { description: null });
});

test("a stale expected_revision is E_REVISION_CONFLICT with details.current_revision and writes nothing", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  await f.mutation("agent.update", { agent_id: f.agent_id, expected_revision: 0, title: "First" });
  const receipts = (await f.store.all("SELECT * FROM command_receipts")).length;
  const events = (await f.store.all("SELECT * FROM events")).length;
  const id = uuidv7();
  const stale = await errorOf(f.mutation("agent.update", { agent_id: f.agent_id, expected_revision: 0, title: "Lost" }, id));
  assert.equal(stale.code, "E_REVISION_CONFLICT");
  assert.deepEqual(stale.details, { current_revision: 1 });
  assert.equal((await f.store.all("SELECT * FROM command_receipts")).length, receipts);
  assert.equal((await f.store.all("SELECT * FROM events")).length, events);
  assert.equal((await f.store.all("SELECT title FROM agents WHERE id = ?", f.agent_id))[0].title, "First");
  // A refusal leaves no receipt, so the same command_id with the fresh revision runs.
  assert.equal((await f.mutation("agent.update", { agent_id: f.agent_id, expected_revision: 1, title: "Second" }, id)).agent.title, "Second");
});

test("an update whose values equal the row is a no-op: no revision bump, no event, but a replayable receipt", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t, { title: "Same" });
  const events = (await f.store.all("SELECT * FROM events")).length;
  const id = uuidv7();
  const same = await f.mutation("agent.update", { agent_id: f.agent_id, expected_revision: 0, title: "Same", description: null }, id);
  assertWire("agent.update", same);
  assert.equal(same.agent.revision, 0);
  assert.equal((await f.store.all("SELECT * FROM events")).length, events, "no agent.updated event");
  assert.deepEqual(await f.mutation("agent.update", { agent_id: f.agent_id, expected_revision: 0, title: "Same", description: null }, id), { ...same, receipt: { ...same.receipt, replayed: true } });
  assert.equal((await errorOf(f.mutation("agent.update", { agent_id: f.agent_id, expected_revision: 4, title: "Same" }))).code, "E_REVISION_CONFLICT", "a no-op still checks the revision");
  // An unchanged field beside a real change records only the real change.
  const described = await f.mutation("agent.update", { agent_id: f.agent_id, expected_revision: 0, title: "Same", description: "New line" });
  const [event] = await f.store.all("SELECT payload_json FROM events WHERE command_id = ?", described.receipt.command_id);
  assert.deepEqual(JSON.parse(event.payload_json).changed, { description: "New line" });
});

test("agent.update refuses malformed values, empty updates, unknown agents, and unauthorized callers before any write", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const agent_id = f.agent_id;
  const receipts = (await f.store.all("SELECT * FROM command_receipts")).length;
  for (const body of [
    { agent_id, title: "No revision" },
    { agent_id, expected_revision: -1, title: "x" },
    { agent_id, expected_revision: "0", title: "x" },
    { agent_id, expected_revision: 0 },
    { agent_id, expected_revision: 0, unknown: true },
    { agent_id: "not-a-uuid", expected_revision: 0, title: "x" },
    { agent_id, expected_revision: 0, title: "x".repeat(81) },
    { agent_id, expected_revision: 0, title: " " },
    { agent_id, expected_revision: 0, title: 3 },
    { agent_id, expected_revision: 0, description: "x".repeat(201) },
  ]) assert.equal((await errorOf(f.mutation("agent.update", body))).code, "E_INVALID_ARGUMENT", JSON.stringify(body).slice(0, 120));
  assert.equal((await errorOf(f.mutation("agent.update", { agent_id: uuidv7(), expected_revision: 0, title: "x" }))).code, "E_NOT_FOUND");
  assert.equal((await errorOf(f.mutation("agent.update", { agent_id, expected_revision: 0, title: "x" }, uuidv7(), { ...human, readonly: true }))).code, "E_PROTOCOL_MAJOR");
  assert.equal((await errorOf(f.mutation("agent.update", { agent_id, expected_revision: 0, title: "x" }, uuidv7(), { ...human, role: "hook" }))).code, "E_ROLE_FORBIDDEN");
  assert.equal((await f.store.all("SELECT * FROM command_receipts")).length, receipts);
  assert.deepEqual((await f.store.all("SELECT revision, title FROM agents WHERE id = ?", agent_id))[0], { revision: 0, title: null });
});

test("agent.update registry row: State-group Mutation for desktop and cli, with command_id required", () => {
  const row = registry.lookup("agent.update");
  assert.equal(row.group, "State"); assert.equal(row.class, "Mutation");
  assert.deepEqual(row.roles, ["desktop", "cli"]); assert.deepEqual(row.hook_tokens, []);
  assert.notEqual(registry.validateBody("agent.update", "request", { agent_id: uuidv7(), expected_revision: 0, title: "x" }), null, "command_id is required");
  assert.equal(registry.validateBody("agent.update", "request", { command_id: uuidv7(), agent_id: uuidv7(), expected_revision: 0, title: null }), null, "null clears a label");
});
