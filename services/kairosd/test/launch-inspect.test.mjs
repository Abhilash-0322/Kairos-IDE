// M9 section 7.2 (outline 1.7): `workspace.inspect` after a launch — the WorkspaceView fields, the
// dirty counts, and the `ready` to `missing` observation (O1/O3 failing) recorded as an internal apply.
import assert from "node:assert/strict";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { branchName, taskSlug, worktreePath } from "@kairos/git";
import { uuidv7 } from "@kairos/storage";
import { LaunchRuntime } from "../dist/launch/runtime.js";
import { createBody, fakeHost, openLaunchStore, scratch, seedRepo } from "./launch-helpers.mjs";
import { makeRepo } from "../../../packages/git/test/helpers.mjs";

let store;
const cleanups = [];
before(async () => {
  store = await openLaunchStore();
});
after(async () => {
  await store.close();
  for (const c of cleanups) c();
});

function makeRuntime(host) {
  const published = [];
  const runtime = new LaunchRuntime({
    storage: store.storage,
    installId: "install-test",
    runtimesDir: join(store.dir, "runtimes"),
    supportDir: store.dir,
    socketPath: join(store.dir, "run", "ksp.sock"),
    host: async () => host.port,
    publish: (record) => published.push(record),
    trace: () => {},
    newId: uuidv7,
  });
  return { runtime, published };
}

async function launched() {
  const s = scratch("kairos-launch-inspect-");
  cleanups.push(s.cleanup);
  const repo = makeRepo(s.dir);
  const seeded = await seedRepo(store, repo);
  const [task] = await store.all("SELECT key FROM tasks WHERE id = ?", seeded.task_id);
  const host = fakeHost();
  const { runtime } = makeRuntime(host);
  const res = await runtime.pipeline.create(createBody(seeded));
  const [row] = await store.all("SELECT * FROM sessions WHERE id = ?", res.session_id);
  const slug = taskSlug(task.key, seeded.task_id);
  return { repo, seeded, runtime, res, row, path: worktreePath(repo.primary, slug, res.agent_id), branch: branchName(slug, res.agent_id) };
}

test("workspace.inspect: the launched workspace's view, then its dirty counts (M9 section 7.2)", async () => {
  const f = await launched();
  const view = await f.runtime.inspectWorkspace(f.row.workspace_id);
  assert.equal(view.workspace_id, f.row.workspace_id);
  assert.equal(view.repository_id, f.seeded.repository_id);
  assert.equal(view.task_id, f.seeded.task_id);
  assert.equal(view.agent_id, f.res.agent_id);
  assert.equal(view.kind, "linked");
  assert.equal(view.path, f.path);
  assert.equal(view.branch, f.branch);
  assert.equal(view.state, "ready");
  assert.deepEqual(view.ownership, { ok: true });
  assert.equal(view.head_oid, f.repo.head);
  assert.equal(view.base_oid, f.repo.head);
  assert.deepEqual(view.dirty, { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 });
  assert.equal(view.ahead, 0);
  assert.equal(view.behind, 0);
  assert.equal(view.merged, true, "head is the integration ref");
  assert.equal(view.open_operation, null, "every launch operation ended");
  assert.ok(!Number.isNaN(Date.parse(view.checked_at)));

  writeFileSync(join(f.path, "new-file.txt"), "the agent wrote this\n");
  writeFileSync(join(f.repo.primary, "tracked.txt"), "change in the worktree? no, primary\n");
  const dirty = await f.runtime.inspectWorkspace(f.row.workspace_id);
  assert.deepEqual(dirty.dirty, { staged: 0, unstaged: 0, untracked: 1, conflicted: 0 });
  assert.equal(dirty.state, "ready", "an observation never repairs");
  const [ws] = await store.all("SELECT state FROM workspaces WHERE id = ?", f.row.workspace_id);
  assert.equal(ws.state, "ready");
});

test("workspace.inspect: O1/O3 fail on a removed worktree; the view says missing and kairosd records it (D4-M9-6)", async () => {
  const f = await launched();
  renameSync(f.path, `${f.path}-elsewhere`);
  const view = await f.runtime.inspectWorkspace(f.row.workspace_id);
  assert.equal(view.state, "missing");
  assert.deepEqual(view.ownership.ok, false);
  // The path is gone (O1); Git still lists the moved worktree, so O3 holds (section 7.2: O1 or O3).
  assert.ok(view.ownership.failed.includes("O1"), JSON.stringify(view.ownership));
  const [ws] = await store.all("SELECT state FROM workspaces WHERE id = ?", f.row.workspace_id);
  assert.equal(ws.state, "missing", "the ready to missing transition is recorded");
  const events = await store.all("SELECT type FROM events WHERE type = 'workspace.state_changed'");
  assert.ok(events.length >= 1);
  const again = await f.runtime.inspectWorkspace(f.row.workspace_id);
  assert.equal(again.state, "missing", "idempotent: no second transition");
});

test("workspace.inspect: an unknown workspace_id is null (the KSP handler maps it to E_NOT_FOUND)", async () => {
  const host = fakeHost();
  const { runtime } = makeRuntime(host);
  assert.equal(await runtime.inspectWorkspace(uuidv7()), null);
});
