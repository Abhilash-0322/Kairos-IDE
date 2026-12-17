// M8-C2: exactly one task (KAI-034, outline 1.3). 100% of 50 session.create calls without
// task_id are refused with no side effect; 100% of 50 attempts to change agents.task_id are
// refused. Also the launch refusals around it: a closed task, no repository (HR3 A), a relaunch
// under another task, and a relaunch while the agent's session is live.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { code, openIdentityStore, seed, toRunning, trigger } from "./identity-helpers.mjs";

let store;
before(async () => {
  store = await openIdentityStore();
});
after(() => store?.close());

test("M8-C2: 50 of 50 session.create calls without task_id are refused with no side effect", async () => {
  const { task } = await seed(store);
  const existing = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "generic" });
  const before = await store.snapshot();
  const shapes = [
    (i) => ({ agent_id: null, provider: "generic", title: `no task ${i}` }),
    (i) => ({ task_id: null, agent_id: null, provider: "codex", title: `null task ${i}` }),
    (i) => ({ agent_id: existing.agent_id, provider: "generic", n: i }),
    (i) => ({ agent_id: existing.agent_id, provider: "generic", repository_id: null, n: i }),
    (i) => ({ provider: "generic", n: i }),
  ];
  let refused = 0;
  for (let i = 0; i < 50; i += 1) {
    await assert.rejects(store.run("session.create", shapes[i % shapes.length](i)), code("E_INVALID_ARGUMENT"));
    refused += 1;
  }
  // No row in any table changed: no agent, workspace, session, event, operation, or receipt.
  assert.deepEqual(await store.snapshot(), before);
  console.log(`# M8-C2 missing task_id: refused=${refused}/50 tables_changed=0`);
  assert.equal(refused, 50);
});

test("M8-C2: 50 of 50 attempts to change agents.task_id are refused", async () => {
  const { tasks } = await seed(store, { tasks: 3 });
  const agents = [];
  for (const t of tasks) agents.push(await store.run("session.create", { task_id: t.task_id, agent_id: null, provider: "generic" }));
  const owners = () => store.all("SELECT id, task_id FROM agents ORDER BY id");
  const before = await owners();
  let refused = 0;
  for (let i = 0; i < 50; i += 1) {
    const agent = agents[i % 3];
    const target = tasks[(i + 1) % 3].task_id;
    if (i % 2 === 0) {
      // Through the database: the agents_identity_immutable trigger.
      await assert.rejects(store.sql("UPDATE agents SET task_id = ? WHERE id = ?", target, agent.agent_id), (e) => e.code === "S_CONSTRAINT" && /agent identity is immutable/.test(e.message));
    } else {
      // Through the API: a relaunch naming another task never retargets the agent.
      await assert.rejects(store.run("session.create", { task_id: target, agent_id: agent.agent_id, provider: "generic" }), code("E_INVALID_ARGUMENT"));
    }
    refused += 1;
  }
  assert.deepEqual(await owners(), before);
  console.log(`# M8-C2 agents.task_id changes: refused=${refused}/50 (25 trigger, 25 relaunch) owners_changed=0`);
  assert.equal(refused, 50);
});

test("a closed task refuses a launch with E_TASK_CLOSED and no side effect; the user reopens it", async () => {
  const { task } = await seed(store);
  assert.equal((await store.run("task.update", { task_id: task.task_id, status: "resolved" }, { expected_revision: 0 })).status, "resolved");
  const before = await store.snapshot();
  await assert.rejects(store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "generic" }), code("E_TASK_CLOSED"));
  assert.deepEqual(await store.snapshot(), before);
  await store.run("task.update", { task_id: task.task_id, status: "in-progress" }, { expected_revision: 1 });
  assert.equal((await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "generic" })).created, true);
});

test("HR3 A: no launch in a project without a registered repository", async () => {
  const project = await store.run("project.create", { name: "Bare" });
  const task = await store.run("task.create", { project_id: project.project_id, title: "t" });
  const before = await store.snapshot();
  await assert.rejects(store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "generic" }), code("E_INVALID_ARGUMENT"));
  assert.deepEqual(await store.snapshot(), before);
});

test("a relaunch while the agent's session is created or live is E_SPAWN_CONFLICT; after it ends, it reuses the workspace", async () => {
  const { task } = await seed(store);
  const first = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "generic" });
  const relaunch = { task_id: task.task_id, agent_id: first.agent_id, provider: "generic" };
  await assert.rejects(store.run("session.create", relaunch), code("E_SPAWN_CONFLICT")); // created counts as live
  await toRunning(store, first);
  await assert.rejects(store.run("session.create", relaunch), code("E_SPAWN_CONFLICT"));
  await trigger(store, first, { kind: "exit", reason: "exited" });
  const second = await store.run("session.create", relaunch);
  assert.deepEqual([second.created, second.agent_id, second.workspace_id], [false, first.agent_id, first.workspace_id]);
  assert.notEqual(second.session_id, first.session_id);
});

test("project.add_repository reuses a (machine_id, common_dir) row and adds only a membership", async () => {
  const a = await store.run("project.create", { name: "A" });
  const b = await store.run("project.create", { name: "B" });
  const repository = { machine_id: "m-share", common_dir: "/shared/.git", primary_path: "/shared" };
  const first = await store.run("project.add_repository", { project_id: a.project_id, repository });
  const second = await store.run("project.add_repository", { project_id: b.project_id, repository });
  const again = await store.run("project.add_repository", { project_id: a.project_id, repository });
  assert.deepEqual([first.created_repository, second.created_repository, second.repository_id], [true, false, first.repository_id]);
  assert.deepEqual([again.added, again.created_repository], [false, false]);
  assert.equal((await store.all("SELECT count(*) AS n FROM repositories WHERE machine_id = 'm-share'"))[0].n, 1);
  await assert.rejects(store.run("project.add_repository", { project_id: a.project_id, repository: { ...repository, common_dir: "rel/.git" } }), code("E_INVALID_ARGUMENT"));
});
