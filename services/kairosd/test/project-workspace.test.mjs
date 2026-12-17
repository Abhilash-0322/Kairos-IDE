// KAI-099: a project's repository is optional. A launch uses the one usable checkout, or a
// private scratch repository that kairosd makes and registers once.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { SCRATCH_DIR, usableRepository } from "../dist/launch/project-workspace.js";
import { MACHINE, openIdentityStore } from "./identity-helpers.mjs";
import { git, makeRepo, scratch } from "../../../packages/git/test/helpers.mjs";

let store;
let tmp;
let deps;
before(async () => {
  tmp = scratch("kairos-projws-");
  store = await openIdentityStore({ modules: [LAUNCH_HANDLER_MODULE] });
  mkdirSync(join(tmp.dir, "support"), { mode: 0o700 });
  deps = {
    query: (name, params) => store.storage.query(name, params),
    addRepository: async (body) => store.run("project.add_repository", { project_id: body.project_id, repository: { machine_id: MACHINE, common_dir: join(body.path, ".git"), primary_path: body.path } }),
    support: join(tmp.dir, "support"),
    gitPath: "/usr/bin/git",
  };
});
after(async () => { await store?.close(); tmp?.cleanup(); });

const register = async (projectId, path) => (await store.run("project.add_repository", { project_id: projectId, repository: { machine_id: MACHINE, common_dir: join(realpathSync(path), ".git"), primary_path: realpathSync(path) } })).repository_id;
const repoCount = async (projectId) => (await store.all("SELECT count(*) AS n FROM project_repositories WHERE project_id = ?", projectId))[0].n;

test("a project with no repository gets one scratch repository, registered once", async () => {
  const notes = (await store.run("project.create", { name: "Notes" })).project_id;
  const first = await usableRepository(deps, { project_id: notes });
  assert.equal(first.kind, "one");
  assert.equal(first.scratch, true);
  assert.equal(first.primary_path, realpathSync(join(deps.support, SCRATCH_DIR, notes)));
  assert.equal(git(first.primary_path, "rev-parse", "--abbrev-ref", "HEAD").trim(), "main", "a main branch with one commit, ready for worktrees");
  assert.ok(existsSync(join(first.primary_path, "README.md")));
  const again = await usableRepository(deps, { project_id: notes });
  assert.equal(again.repository_id, first.repository_id, "a retry reuses the registered scratch repository");
  assert.equal(await repoCount(notes), 1);
});

test("a dead checkout is skipped: the scratch repository stands in; by task_id too", async () => {
  const qa = (await store.run("project.create", { name: "QA" })).project_id;
  const gone = makeRepo(tmp.dir, "gone").primary;
  await register(qa, gone);
  rmSync(gone, { recursive: true, force: true });
  const task = await store.run("task.create", { project_id: qa, title: "Check the flow" });
  const picked = await usableRepository(deps, { task_id: task.task_id });
  assert.equal(picked.kind, "one");
  assert.equal(picked.scratch, true);
  assert.equal(picked.project_id, qa);
  assert.equal(await repoCount(qa), 2, "the dead registration stays; launches name the scratch one explicitly");
});

test("one live checkout is used as is; several live ones still need a choice; an unknown project is no-project", async () => {
  const app = (await store.run("project.create", { name: "App" })).project_id;
  const live = makeRepo(tmp.dir, "live").primary;
  const id = await register(app, live);
  assert.deepEqual(await usableRepository(deps, { project_id: app }), { kind: "one", repository_id: id, primary_path: realpathSync(live), scratch: false, project_id: app });
  await register(app, makeRepo(tmp.dir, "live2").primary);
  assert.deepEqual(await usableRepository(deps, { project_id: app }), { kind: "several" });
  assert.deepEqual(await usableRepository(deps, { project_id: "01a00000-0000-7000-8000-000000000000" }), { kind: "no-project" });
});

// KAI-182: ECC Tools got a scratch repository while it had none, then a real checkout. The desktop
// then refused every launch ("several repositories") though the scratch one only stood in.
test("KAI-182: a scratch repository yields to a real checkout registered after it; two real ones still need a choice", async () => {
  const tools = (await store.run("project.create", { name: "Tools" })).project_id;
  const stand = await usableRepository(deps, { project_id: tools });
  assert.equal(stand.scratch, true);
  const real = makeRepo(tmp.dir, "tools-real").primary;
  const id = await register(tools, real);
  assert.equal(await repoCount(tools), 2, "the scratch registration stays for worktrees already made from it");
  assert.deepEqual(await usableRepository(deps, { project_id: tools }), { kind: "one", repository_id: id, primary_path: realpathSync(real), scratch: false, project_id: tools });
  const task = await store.run("task.create", { project_id: tools, title: "Work in the real repository" });
  assert.equal((await usableRepository(deps, { task_id: task.task_id })).repository_id, id, "by task_id too");
  const listed = await store.storage.query("project.repositories", { project_id: tools });
  assert.equal(listed.repositories[0].repository_id, id, "first-usable readers (QChat) see the real checkout first");
  await register(tools, makeRepo(tmp.dir, "tools-real-2").primary);
  assert.deepEqual(await usableRepository(deps, { project_id: tools }), { kind: "several" });
});
