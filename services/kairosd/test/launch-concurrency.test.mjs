// Concurrency and immutability criteria for the launch pipeline (outline 1.7, KAI-040):
// M9-C1 (assignment is immutable), M9-C2 (one worktree per agent, concurrent relaunch half),
// M8-C17 (launch retry never duplicates).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createBody, fakeHost, makePipeline, openLaunchStore, scratch, seedRepo } from "./launch-helpers.mjs";
import { git, makeRepo } from "../../../packages/git/test/helpers.mjs";

let store;
const cleanups = [];
before(async () => {
  store = await openLaunchStore();
});
after(async () => {
  await store.close();
  for (const c of cleanups) c();
});

async function fixture() {
  const s = scratch("kairos-launch-conc-");
  cleanups.push(s.cleanup);
  const repo = makeRepo(s.dir);
  const seeded = await seedRepo(store, repo);
  return { repo, seeded };
}

const worktrees = (repo) => git(repo.primary, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length;

test("M9-C1: 200 attempts to rewrite a workspace's identity or an assignment are refused by the database trigger", async () => {
  const f = await fixture();
  const host = fakeHost();
  const { pipeline } = makePipeline(store, { host });
  const res = await pipeline.create(createBody(f.seeded));
  const [row] = await store.all("SELECT workspace_id FROM sessions WHERE id = ?", res.session_id);
  const wid = row.workspace_id;
  const attempts = [
    ["UPDATE workspaces SET immutable_path = '/elsewhere' WHERE id = ?", [wid]],
    ["UPDATE workspaces SET branch = 'kairos/elsewhere' WHERE id = ?", [wid]],
    ["UPDATE workspaces SET repository_id = '01a1f5b2-c013-768e-b0ba-f7a46c27e643' WHERE id = ?", [wid]],
    ["UPDATE workspaces SET kind = 'primary' WHERE id = ?", [wid]],
    ["UPDATE workspaces SET task_id = '01a1f5b2-c013-768e-b0ba-f7a46c27e643' WHERE id = ?", [wid]],
    ["UPDATE workspace_assignments SET workspace_id = '01a1f5b2-c013-768e-b0ba-f7a46c27e643' WHERE agent_id = ?", [res.agent_id]],
  ];
  let refused = 0;
  for (let i = 0; i < 200; i += 1) {
    const [sql, params] = attempts[i % attempts.length];
    try {
      await store.sql(sql, ...params);
    } catch {
      refused += 1;
    }
  }
  assert.equal(refused, 200, "every identity rewrite is refused");
  const [ws] = await store.all("SELECT immutable_path, branch, state FROM workspaces WHERE id = ?", wid);
  const view = await store.query("workspace.get", { workspace_id: wid });
  assert.equal(view.workspace.immutable_path, ws.immutable_path, "a metadata refresh reads the same path");
});

test("M9-C2 (relaunch half): 50 concurrent relaunches of one agent provision 0 new worktrees; 1 succeeds", async () => {
  const f = await fixture();
  const host = fakeHost();
  const { pipeline } = makePipeline(store, { host });
  const first = await pipeline.create(createBody(f.seeded));
  await store.apply("session.trigger", { session_id: first.session_id, runtime_epoch: first.runtime_epoch, trigger: { kind: "exit", reason: "exited" } });
  const start = worktrees(f.repo);
  const results = await Promise.all(
    Array.from({ length: 50 }, () => pipeline.create(createBody(f.seeded, { agent_id: first.agent_id })).then(
      (res) => ({ ok: true, res }),
      (e) => ({ ok: false, code: e.error?.code }),
    )),
  );
  const won = results.filter((r) => r.ok);
  const conflicts = results.filter((r) => !r.ok && r.code === "E_SPAWN_CONFLICT");
  assert.equal(won.length + conflicts.length, 50, JSON.stringify(results.filter((r) => !r.ok && r.code !== "E_SPAWN_CONFLICT")));
  assert.equal(won.length, 1, "exactly one relaunch wins");
  assert.equal(won[0].res.created, false);
  assert.equal(worktrees(f.repo), start, "0 new worktrees");
  assert.equal((await store.all("SELECT count(*) AS n FROM workspaces w JOIN workspace_assignments a ON a.workspace_id = w.id WHERE a.agent_id = ?", first.agent_id))[0].n, 1, "one row");
  const branches = git(f.repo.primary, "for-each-ref", "--format=%(refname)", "refs/heads/kairos/").split("\n").filter(Boolean);
  assert.equal(branches.length, 1, "one branch");
});

test("M8-C17: 50 retries of an open session.create get E_IN_PROGRESS or the receipt; 1 spawn reaches the host", async () => {
  const f = await fixture();
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const host = fakeHost({ answer: async () => (await gate, { ok: true, body: { state: "running" } }) });
  const { pipeline } = makePipeline(store, { host, waitMs: 25 });
  const body = createBody(f.seeded);
  const attempts = await Promise.all(
    Array.from({ length: 51 }, (_, i) =>
      (i === 0 ? new Promise((r) => setTimeout(r, 50)).then(() => pipeline.create(body)) : pipeline.create(body)).then(
        (res) => ({ kind: "receipt", res }),
        (e) => ({ kind: e.error?.code ?? "other", e }),
      ),
    ),
  );
  release();
  // Every retry so far: E_IN_PROGRESS (attempt 0 waited for the open operation to register first).
  assert.ok(attempts.every((a) => a.kind === "E_IN_PROGRESS" || a.kind === "receipt"), JSON.stringify(attempts.filter((a) => a.kind !== "E_IN_PROGRESS" && a.kind !== "receipt").map((a) => a.e?.message ?? a.kind)));
  let final;
  for (let i = 0; i < 200 && final === undefined; i += 1) {
    final = await pipeline.create(body).catch((e) => {
      if (e.error?.code !== "E_IN_PROGRESS") throw e;
      return undefined;
    });
  }
  assert.ok(final !== undefined, "the outcome arrived");
  assert.equal(host.spawns.length, 1, "0 extra spawns reached the host");
  assert.equal((await store.all("SELECT count(*) AS n FROM agents WHERE task_id = ?", f.seeded.task_id))[0].n, 1);
  assert.equal((await store.all("SELECT count(*) AS n FROM sessions WHERE agent_id = ?", final.agent_id))[0].n, 1);
});

test("KAI-159: session.create --agent refuses while the agent has a live runtime, as session.resume does; it relaunches once that runtime ends", async () => {
  const f = await fixture();
  const host = fakeHost();
  const { pipeline } = makePipeline(store, { host });
  const first = await pipeline.create(createBody(f.seeded));
  const spawnsBefore = host.spawns.length;
  const operationsBefore = (await store.all("SELECT count(*) AS n FROM operations WHERE resource_id = ?", first.agent_id))[0].n;
  // Live (a reopen script after auto-resume already brought the agent back): refused, no write, no spawn.
  for (const state of ["running", "waiting_input"]) {
    if (state === "waiting_input") await store.apply("session.trigger", { session_id: first.session_id, runtime_epoch: first.runtime_epoch, trigger: { kind: "turn_end" } }).catch(() => undefined);
    await assert.rejects(pipeline.create(createBody(f.seeded, { agent_id: first.agent_id })), (e) => {
      assert.equal(e.error?.code, "E_SPAWN_CONFLICT");
      assert.equal(e.error?.details?.session_id, first.session_id);
      return true;
    });
  }
  assert.equal(host.spawns.length, spawnsBefore, "no second process");
  assert.equal((await store.all("SELECT count(*) AS n FROM operations WHERE resource_id = ?", first.agent_id))[0].n, operationsBefore, "no launch intent");
  assert.equal((await store.all("SELECT count(*) AS n FROM sessions WHERE agent_id = ?", first.agent_id))[0].n, 1);
  // Ended: the same relaunch goes through.
  await store.apply("session.trigger", { session_id: first.session_id, runtime_epoch: first.runtime_epoch, trigger: { kind: "exit", reason: "exited" } });
  const relaunched = await pipeline.create(createBody(f.seeded, { agent_id: first.agent_id }));
  assert.equal(relaunched.agent_id, first.agent_id);
  assert.equal(relaunched.created, false);
  assert.equal(host.spawns.length, spawnsBefore + 1);
});
