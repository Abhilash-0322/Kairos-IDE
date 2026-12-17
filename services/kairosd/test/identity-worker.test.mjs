// The identity spine through kairosd's adapter and the storage workers (KAI-034, outline 1.3):
// P-1's project.create, task.create, task.list; AM4-02's project.add_repository; idempotent
// creation by command ID; ascending-ID paging; and task.get and agent.get views.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { isId } from "@kairos/domain";
import { storageIdentity } from "../dist/identity/index.js";
import { code, meta, openIdentityStore, seed } from "./identity-helpers.mjs";

let store;
let identity;
before(async () => {
  store = await openIdentityStore();
  identity = storageIdentity(store.storage);
});
after(() => store?.close());

test("project.create and task.create are idempotent by command ID; a different body under the same ID conflicts", async () => {
  const args = { name: "Kairos" };
  const m = meta("project.create", args);
  const first = await store.storage.command("project.create", args, m);
  const again = await store.storage.command("project.create", args, m);
  assert.deepEqual(again.result, first.result);
  assert.equal(again.replayed, true);
  assert.equal((await identity.projectsAfter(null, 100)).filter((p) => p.name === "Kairos").length, 1);
  await assert.rejects(store.storage.command("project.create", { name: "Other" }, { ...m, input_hash: "different" }), code("S_CONFLICT"));
});

test("task.create mints a task-<12 hex> key, or keeps a given one unique per install", async () => {
  const { project } = await seed(store, { tasks: 0 });
  const minted = await store.run("task.create", { project_id: project.project_id, title: "minted" });
  assert.match(minted.key, /^task-[0-9a-f]{12}$/);
  assert.deepEqual([minted.status, minted.revision, isId(minted.task_id)], ["backlog", 0, true]);
  const given = await store.run("task.create", { project_id: project.project_id, title: "given", key: "KAI-999" });
  assert.equal(given.key, "KAI-999");
  const other = await seed(store, { tasks: 0, name: "Other" });
  await assert.rejects(store.run("task.create", { project_id: other.project.project_id, title: "dup", key: "KAI-999" }), code("E_INVALID_ARGUMENT"));
  await assert.rejects(store.run("task.create", { project_id: project.project_id, title: "bad", key: "../escape" }), code("E_INVALID_ARGUMENT"));
  // KAI-187: 00000000-0000-7000-8000-000000000000 is the built-in All project now, so probe another unknown ID.
  await assert.rejects(store.run("task.create", { project_id: "00000000-0000-7000-8000-00000000dead", title: "x" }), code("E_NOT_FOUND"));
});

test("task.list pages in ascending task_id, filtered by project, with no repeats across pages", async () => {
  const { project, tasks } = await seed(store, { tasks: 7, name: "Paged" });
  const seen = [];
  let after = null;
  for (;;) {
    const page = await identity.tasksAfter(project.project_id, after, 3);
    if (page.length === 0) break;
    seen.push(...page.map((t) => t.task_id));
    after = page.at(-1).task_id;
  }
  assert.deepEqual(seen, tasks.map((t) => t.task_id).sort());
  assert.equal(new Set(seen).size, 7);
  const all = await identity.tasksAfter(null, null, 1000);
  assert.ok(all.length > 7);
});

test("task.get and agent.get keep provider identity apart from the runtime generation", async () => {
  const { task } = await seed(store);
  const s = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "codex", title: "Coder" });
  const view = await identity.task(task.task_id);
  assert.equal(view.key, task.key);
  assert.deepEqual(view.agents.map((a) => [a.agent_id, a.provider, a.stage, a.title]), [[s.agent_id, "codex", "backlog", "Coder"]]);
  // created: no runtime generation yet; provider conversation not bound.
  assert.deepEqual([view.agents[0].runtime, view.agents[0].provider_session_id], [null, null]);
  await store.apply("session.apply_trigger", { session_id: s.session_id, runtime_epoch: 1, trigger: { kind: "spawn_sent" } });
  await store.apply("agent.bind_provider_identity", { agent_id: s.agent_id, provider_session_id: "thread-1" });
  const agent = await identity.agent(s.agent_id);
  assert.deepEqual(agent.runtime, { session_id: s.session_id, runtime_epoch: 1, runtime_id: s.runtime_id });
  assert.equal(agent.provider_session_id, "thread-1");
  assert.equal(await identity.task("00000000-0000-7000-8000-000000000000"), null);
  assert.equal((await identity.trace()).totalFailures, 0);
});
