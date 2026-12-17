// M9 sections 6.3, 6.4 and 7.3 (KAI-088 lane B): task-completion cleanup over real storage
// workers and real Git in scratch repositories. Launches go through the P1 pipeline with a
// scripted PTY host, so every workspace is provisioned exactly as production provisions it.
// Covered: every refusal, preview without effects, drift and plan checks, receipts, a dirty
// worktree archived and restorable from its ref, ancestor and squash-merged branches deleted
// and unmerged ones kept, recovery after an injected kill at every journal point, and the
// purge hold with an injected clock. KAI-189's rule (M9 section 6.4) is in cleanup-hold.test.mjs:
// integrated, clean worktrees are removed at once; the rest wait 48 hours, then 5 days in the trash.
//
// Cost: the file's time is Git process spawns. The kill points share one fixture: each run is
// killed at the next journal point and the next run, a restarted kairosd's recovery, resumes it.
// Each case has its own database and repository, so CONCURRENCY cases run at once.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { RepoMutex, branchName, taskSlug, trashManifestPath, worktreePath } from "@kairos/git";
import { UUID_V7, openStorage, uuidv7 } from "@kairos/storage";
import { CLEANUP_HANDLER_MODULE, CleanupRuntime, InjectedCrash, TRASH_HOLD_MS } from "../dist/cleanup/runtime.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { MACHINE, TEST_MODULE, meta } from "./identity-helpers.mjs";
import { createBody, fakeHost, kspCode, makePipeline, migrationsWithPending, seedRepo } from "./launch-helpers.mjs";
import { GIT_PATH, git, makeRepo, refs, scratch, testGit, treeHash } from "../../../packages/git/test/helpers.mjs";

const INSTALL = "install-test";
const CONCURRENCY = 3;
const cleanups = [];

/** Real storage workers over a fresh database with every handler module cleanup needs. */
async function openStore() {
  const migrations = migrationsWithPending();
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "kairos-cleanup-"));
  const storage = await openStorage({
    supportDir: dir,
    lock: { path: join(dir, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "test",
    handlerModules: [DOMAIN_HANDLER_MODULE, TEST_MODULE, LAUNCH_HANDLER_MODULE, CLEANUP_HANDLER_MODULE],
    migrationsDir: migrations.dir,
  });
  return {
    storage,
    dir,
    run: async (name, args, extra = {}) => (await storage.command(name, args, meta(name, args, extra))).result,
    apply: async (name, args) => (await storage.apply(name, args)).result,
    all: (sql, ...params) => storage.query("test.all", { sql, params }),
    sql: (sql, ...params) => storage.apply("test.sql", { sql, params }),
    close: async () => {
      await storage.close();
      rmSync(dir, { recursive: true, force: true });
      migrations.cleanup();
    },
  };
}

after(() => {
  for (const c of cleanups) c();
});

/** One case on a store of its own: global queries (recover, purge, sweep, row counts) see only this case. */
function cleanupCase(name, fn) {
  test(name, async (t) => {
    const st = await openStore();
    try {
      await fn(st, t);
    } finally {
      await st.close();
    }
  });
}

function runtime(st, extra = {}) {
  const traces = [];
  const rt = new CleanupRuntime({ storage: st.storage, git: testGit(), mutex: new RepoMutex(), installId: INSTALL, newId: uuidv7, trace: (event, fields) => traces.push({ event, ...fields }), ...extra });
  return Object.assign(rt, { traces });
}

/** One scratch repository, a project, a task, and `agents` launched agents whose sessions have exited. */
async function fixture(st, { agents = 1, exit = true } = {}) {
  const s = scratch("kairos-cleanup-fx-");
  cleanups.push(s.cleanup);
  const repo = makeRepo(s.dir);
  const seeded = await seedRepo(st, repo);
  const [task] = await st.all("SELECT key FROM tasks WHERE id = ?", seeded.task_id);
  const host = fakeHost();
  const { pipeline } = makePipeline(st, { host });
  const out = [];
  for (let i = 0; i < agents; i += 1) {
    const res = await pipeline.create(createBody(seeded));
    const [row] = await st.all("SELECT * FROM sessions WHERE id = ?", res.session_id);
    if (exit) await st.apply("session.trigger", { session_id: res.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason: "exited" }, exit: { code: 0, signal: null } });
    const slug = taskSlug(task.key, seeded.task_id);
    out.push({ res, workspace_id: row.workspace_id, session_id: res.session_id, agent_id: res.agent_id, path: worktreePath(repo.primary, slug, res.agent_id), branch: branchName(slug, res.agent_id) });
  }
  return { repo, seeded, agents: out, slug: taskSlug(task.key, seeded.task_id) };
}

const exec = (rt, plan, extra = {}) => rt.execute({ command_id: uuidv7(), plan_id: plan.plan_id, plan_hash: plan.plan_hash, ...extra }, "cli", UUID_V7);
const wsRow = async (st, id) => (await st.all("SELECT * FROM workspaces WHERE id = ?", id))[0];
const commit = (path, file, text, message = file) => {
  writeFileSync(join(path, file), text);
  git(path, "add", file);
  git(path, "commit", "-q", "-m", message);
  return git(path, "rev-parse", "HEAD");
};
async function codeOf(promise) {
  try {
    await promise;
  } catch (error) {
    return error.code;
  }
  return "resolved";
}

describe("M9 cleanup cases", { concurrency: CONCURRENCY }, () => {
cleanupCase("merged clean (KAI-189): no archive, worktree removed at once (no trash), branch deleted, sessions ended, primary untouched", async (st) => {
  const f = await fixture(st);
  const a = f.agents[0];
  const primaryTree = treeHash(f.repo.primary);
  const primaryHead = git(f.repo.primary, "rev-parse", "HEAD");
  const rt = runtime(st);
  const plan = await rt.preview({ task_id: f.seeded.task_id });
  assert.equal(plan.items.length, 1);
  const item = plan.items[0];
  assert.equal(item.refused, null);
  assert.equal(item.merged, true);
  assert.equal(item.integrated_via, "ancestor");
  assert.deepEqual(item.steps, ["remove_worktree", "delete_branch", "end_sessions"]);
  assert.equal(item.disposal, "remove");
  assert.equal(item.archive_ref, null);
  assert.equal(item.trash_path, null, "nothing goes to the trash");
  assert.deepEqual(item.sessions.map((x) => x.session_id), [a.session_id]);

  const out = await exec(rt, plan);
  assert.deepEqual(out.items, [{ workspace_id: a.workspace_id, outcome: "done", code: null }]);
  assert.equal(out.receipt.replayed, false);
  assert.equal(out.retired[0].branch_deleted, true);
  assert.equal(out.retired[0].disposal, "remove");
  const ws = await wsRow(st, a.workspace_id);
  assert.equal(ws.state, "purged", "removed at once: the row goes straight to purged");
  assert.equal(ws.trash_path, null);
  assert.equal(existsSync(a.path), false);
  assert.equal(existsSync(join(f.repo.primary, ".worktrees", f.slug)), false, "empty task directories are removed");
  assert.equal(existsSync(join(f.repo.primary, ".worktrees", ".trash")), false, "nothing was staged in the trash");
  assert.equal((await testGit().worktreeList(f.repo.commonDir)).some((w) => w.path === a.path), false, "Git no longer lists it");
  assert.equal(await testGit().refOid(f.repo.primary, `refs/heads/${a.branch}`), null, "the merged branch is deleted");
  const [session] = await st.all("SELECT ended FROM sessions WHERE id = ?", a.session_id);
  assert.equal(session.ended, "workspace_trashed");
  const [op] = await st.all("SELECT phase FROM operations WHERE kind = 'cleanup.execute' AND resource_id = ?", plan.plan_id);
  assert.equal(op.phase, "applied");
  assert.equal(treeHash(f.repo.primary), primaryTree, "M9-C10: the primary working tree is unchanged");
  assert.equal(git(f.repo.primary, "rev-parse", "HEAD"), primaryHead);

  // A relaunch of the agent is refused; the workspace can never be used again.
  const { pipeline } = makePipeline(st, { host: fakeHost() });
  assert.equal(await kspCode(pipeline.create(createBody(f.seeded, { agent_id: a.agent_id }))), "E_WORKSPACE_UNAVAILABLE");
});

cleanupCase("dirty and unmerged: archived first, restorable byte for byte from the ref; the unmerged branch is kept", async (st) => {
  const f = await fixture(st);
  const a = f.agents[0];
  const tip = commit(a.path, "feature.txt", "feature\n");
  writeFileSync(join(a.path, "README.md"), "uncommitted edit\n");
  writeFileSync(join(a.path, "notes.md"), "untracked notes\n");
  mkdirSync(join(a.path, "bin"));
  writeFileSync(join(a.path, "bin", "blob"), Buffer.from([0, 255, 10, 13]));
  writeFileSync(join(a.path, ".gitignore"), "dist/\n");
  mkdirSync(join(a.path, "dist"));
  writeFileSync(join(a.path, "dist", "out.js"), "ignored\n");
  const rt = runtime(st);
  const plan = await rt.preview({ task_id: f.seeded.task_id });
  const item = plan.items[0];
  assert.equal(item.merged, false);
  assert.equal(item.branch_kept, "unintegrated");
  assert.deepEqual(item.steps, ["archive", "move_to_trash", "end_sessions"]);
  assert.match(item.archive_ref, new RegExp(`^refs/kairos/archive/${f.slug}/${a.agent_id}/\\d{8}T\\d{6}Z-${plan.plan_id}$`));
  assert.deepEqual(item.dirty, { staged: 0, unstaged: 1, untracked: 3, conflicted: 0 }, "notes.md, bin/blob, .gitignore; dist/ is ignored");

  assert.equal(item.disposal, "trash");
  const out = await exec(rt, plan);
  assert.equal(out.items[0].outcome, "done");
  assert.equal((await wsRow(st, a.workspace_id)).state, "trashed");
  const manifest = JSON.parse(readFileSync(trashManifestPath(item.trash_path), "utf8"));
  assert.equal(manifest.workspace_id, a.workspace_id);
  assert.equal(Date.parse(manifest.purge_after) - Date.parse(manifest.staged_at), TRASH_HOLD_MS, "KAI-189: purged 5 days after trashing");
  assert.equal(TRASH_HOLD_MS, 5 * 24 * 3_600_000);
  const archived = git(f.repo.primary, "rev-parse", item.archive_ref);
  assert.equal(git(f.repo.primary, "rev-parse", `${archived}^`), tip, "the snapshot sits on the branch tip");
  assert.equal(git(f.repo.primary, "show", "-s", "--format=%an", archived), "Kairos archive");
  assert.equal(git(f.repo.primary, "rev-parse", `refs/heads/${a.branch}`), tip, "the unmerged branch is kept");

  // Restore: a fresh worktree from the archive ref reproduces tracked and untracked, non-ignored content.
  const restored = join(f.repo.primary, "..", "restored");
  git(f.repo.primary, "worktree", "add", "-q", "--detach", restored, item.archive_ref);
  assert.equal(readFileSync(join(restored, "README.md"), "utf8"), "uncommitted edit\n");
  assert.equal(readFileSync(join(restored, "notes.md"), "utf8"), "untracked notes\n");
  assert.equal(readFileSync(join(restored, "feature.txt"), "utf8"), "feature\n");
  assert.deepEqual(readFileSync(join(restored, "bin", "blob")), Buffer.from([0, 255, 10, 13]));
  assert.equal(existsSync(join(restored, "dist", "out.js")), false, "ignored files are not archived");
  assert.equal(readFileSync(join(item.trash_path, "dist", "out.js"), "utf8"), "ignored\n", "ignored files stay in the trash for the hold");
  git(f.repo.primary, "worktree", "remove", "--force", restored);
});

cleanupCase("squash-merged branch: detected as integrated, archived (its commits stay reachable), then deleted", async (st) => {
  const f = await fixture(st);
  const a = f.agents[0];
  commit(a.path, "one.txt", "1\n");
  const tip = commit(a.path, "two.txt", "2\n");
  git(f.repo.primary, "merge", "-q", "--squash", a.branch);
  git(f.repo.primary, "commit", "-q", "-m", "squash");
  commit(f.repo.primary, "after.txt", "main moved on\n");
  const rt = runtime(st);
  const plan = await rt.preview({ task_id: f.seeded.task_id });
  const item = plan.items[0];
  assert.equal(item.merged, true);
  assert.ok(["merge-tree", "cherry"].includes(item.integrated_via), item.integrated_via);
  assert.deepEqual(item.steps, ["archive", "remove_worktree", "delete_branch", "end_sessions"], "clean and integrated: removed at once, after the archive");
  const out = await exec(rt, plan);
  assert.equal(out.items[0].outcome, "done");
  assert.equal((await wsRow(st, a.workspace_id)).state, "purged");
  assert.equal(existsSync(a.path), false);
  assert.equal(await testGit().refOid(f.repo.primary, `refs/heads/${a.branch}`), null, "the squash-merged branch is deleted");
  assert.equal(git(f.repo.primary, "rev-parse", item.archive_ref), tip, "the archive ref keeps the original commits");
});

cleanupCase("refusals: primary, live session, live spike cwd, ownership, missing, open operation, locked, submodules; a claimed branch is kept", async (st) => {
  const f = await fixture(st, { agents: 8 });
  const [live, spike, owner, missing, openOp, locked, subs, claimed] = f.agents;
  const [repoRow] = await st.all("SELECT * FROM repositories WHERE id = ?", f.seeded.repository_id);
  const primaryId = uuidv7();
  await st.sql("INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, branch, base_oid, state, created_at, updated_at) VALUES (?, ?, NULL, 'primary', ?, ?, NULL, NULL, 'ready', 0, 0)", primaryId, repoRow.id, repoRow.machine_id, f.repo.primary);
  // Live: a new running session on that workspace (a relaunch would do the same).
  await st.sql("UPDATE sessions SET ended = NULL, exit_json = NULL, state = 'running' WHERE id = ?", live.session_id);
  const gitDir = git(owner.path, "rev-parse", "--path-format=absolute", "--git-dir");
  writeFileSync(join(gitDir, "kairos-owner"), JSON.stringify({ schema: 1, workspace_id: uuidv7(), install_id: INSTALL }) + "\n");
  rmSync(missing.path, { recursive: true, force: true });
  await st.sql("INSERT INTO operations (id, kind, phase, resource_id, recovery_payload, created_at, updated_at) VALUES (?, 'workspace.purge', 'review', ?, '{}', 0, 0)", uuidv7(), openOp.workspace_id);
  git(f.repo.primary, "worktree", "lock", locked.path);
  git(subs.path, "update-index", "--add", "--cacheinfo", `160000,${git(subs.path, "rev-parse", "HEAD")},vendor`);
  // Claimed: another (fixture) workspace row names the same branch.
  await st.sql("INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, branch, base_oid, state, created_at, updated_at) VALUES (?, ?, ?, 'linked', ?, ?, ?, NULL, 'ready', 0, 0)", uuidv7(), repoRow.id, f.seeded.task_id, repoRow.machine_id, join(f.repo.primary, "elsewhere"), claimed.branch);
  const before = refs(f.repo.primary);
  const rt = runtime(st, { liveCwds: () => [join(spike.path, "sub")] });
  const byRepo = await rt.preview({ repository_id: f.seeded.repository_id });
  const refusal = Object.fromEntries(byRepo.items.map((i) => [i.workspace_id, i.refused]));
  assert.equal(refusal[primaryId], "R_PRIMARY");
  assert.equal(refusal[live.workspace_id], "R_LIVE_SESSION");
  assert.equal(refusal[spike.workspace_id], "R_LIVE_SESSION");
  assert.equal(refusal[owner.workspace_id], "R_OWNERSHIP");
  assert.equal(refusal[missing.workspace_id], "R_MISSING");
  assert.equal(refusal[openOp.workspace_id], "R_OPEN_OPERATION");
  assert.equal(refusal[locked.workspace_id], "R_LOCKED");
  assert.equal(refusal[subs.workspace_id], "R_SUBMODULES");
  const claimedItem = byRepo.items.find((i) => i.workspace_id === claimed.workspace_id);
  assert.equal(claimedItem.refused, null);
  assert.equal(claimedItem.branch_kept, "claimed");
  assert.deepEqual(claimedItem.steps, ["remove_worktree", "end_sessions"], "a claimed branch is never deleted; the clean, merged worktree is still removed");

  const out = await exec(rt, byRepo);
  const outcome = Object.fromEntries(out.items.map((i) => [i.workspace_id, `${i.outcome}:${i.code}`]));
  assert.equal(outcome[primaryId], "skipped:R_PRIMARY");
  assert.equal(outcome[live.workspace_id], "skipped:R_LIVE_SESSION");
  assert.equal(outcome[claimed.workspace_id], "done:null");
  assert.ok(existsSync(f.repo.primary) && existsSync(join(f.repo.primary, "README.md")), "the primary checkout stays");
  for (const w of [live, spike, owner, openOp, locked, subs]) assert.ok(existsSync(w.path), `${w.path} is untouched`);
  assert.equal((await wsRow(st, primaryId)).state, "ready");
  assert.equal(refs(f.repo.primary), before, "only the claimed item ran, and it creates or deletes no ref");
  git(f.repo.primary, "worktree", "unlock", locked.path);
});

cleanupCase("preview has no effects; execute refuses an unknown, mismatched, or expired plan, and skips a drifted item", async (st) => {
  const f = await fixture(st, { agents: 2 });
  const [stay, drift] = f.agents;
  commit(stay.path, "x.txt", "x\n");
  writeFileSync(join(stay.path, "dirty.txt"), "d\n");
  const snapshot = async () => ({
    refs: refs(f.repo.primary),
    worktrees: git(f.repo.primary, "worktree", "list", "--porcelain"),
    trees: [f.repo.primary, stay.path, drift.path].map(treeHash),
    status: git(stay.path, "status", "--porcelain=v2", "--untracked-files=all"),
    rows: await st.all("SELECT (SELECT count(*) FROM operations) AS ops, (SELECT count(*) FROM events) AS events, (SELECT group_concat(state) FROM workspaces) AS states"),
  });
  const beforeAll = await snapshot();
  let clock = Date.now();
  const rt = runtime(st, { now: () => clock });
  for (let i = 0; i < 10; i += 1) await rt.preview({ task_id: f.seeded.task_id });
  assert.deepEqual(await snapshot(), beforeAll, "M9-C12: ten previews change no ref, worktree, file, or row");

  const plan = await rt.preview({ task_id: f.seeded.task_id });
  assert.equal(await codeOf(exec(rt, { ...plan, plan_id: uuidv7() })), "E_PLAN_UNKNOWN");
  assert.equal(await codeOf(exec(rt, { ...plan, plan_hash: "0".repeat(64) })), "E_PLAN_MISMATCH");
  assert.deepEqual(await snapshot(), beforeAll, "M9-C15: a mismatched plan_hash runs nothing");
  clock += 10 * 60_000 + 1;
  assert.equal(await codeOf(exec(rt, plan)), "E_PLAN_EXPIRED");

  clock = Date.now();
  const fresh = await rt.preview({ task_id: f.seeded.task_id });
  writeFileSync(join(drift.path, "late.txt"), "written after the preview\n");
  const out = await exec(rt, fresh);
  const by = Object.fromEntries(out.items.map((i) => [i.workspace_id, `${i.outcome}:${i.code}`]));
  assert.equal(by[drift.workspace_id], "skipped:R_DRIFT");
  assert.equal(by[stay.workspace_id], "done:null");
  assert.ok(existsSync(join(drift.path, "late.txt")), "the drifted worktree is untouched");
  assert.equal((await wsRow(st, drift.workspace_id)).state, "ready");

  // The receipt replays; the same command_id with another plan is an idempotency conflict.
  const commandId = uuidv7();
  const third = await rt.preview({ task_id: f.seeded.task_id });
  const first = await rt.execute({ command_id: commandId, plan_id: third.plan_id, plan_hash: third.plan_hash }, "cli", UUID_V7);
  const again = await rt.execute({ command_id: commandId, plan_id: third.plan_id, plan_hash: third.plan_hash }, "cli", UUID_V7);
  assert.equal(again.receipt.replayed, true);
  assert.deepEqual(again.items, first.items);
  assert.equal(await codeOf(rt.execute({ command_id: commandId, plan_id: third.plan_id, plan_hash: "1".repeat(64) }, "cli", UUID_V7)), "E_IDEMPOTENCY_CONFLICT");
});

/** The end state a cleanup of `f` must reach, however many kills interrupt it. */
async function assertRetired(st, f, plan) {
  for (const item of plan.items) {
    const ws = await wsRow(st, item.workspace_id);
    if (item.disposal === "remove") {
      assert.equal(ws.state, "purged", `${item.workspace_id} removed`);
      assert.equal(existsSync(item.path), false);
      assert.equal((await testGit().worktreeList(f.repo.commonDir)).some((w) => w.path === item.path), false);
    } else {
      assert.equal(ws.state, "trashed", `${item.workspace_id} trashed`);
      assert.ok(existsSync(item.trash_path));
      assert.ok(existsSync(trashManifestPath(item.trash_path)), "manifest written");
    }
    if (item.archive_ref !== null) assert.ok(git(f.repo.primary, "rev-parse", item.archive_ref).length === 40);
    const branch = await testGit().refOid(f.repo.primary, `refs/heads/${item.branch}`);
    assert.equal(branch === null, item.steps.includes("delete_branch"), "the branch is deleted exactly when planned");
  }
  const open = await st.all("SELECT id, kind, phase FROM operations WHERE kind IN ('cleanup.execute','workspace.cleanup') AND phase NOT IN ('applied')");
  assert.deepEqual(open, [], "every cleanup operation ended applied");
}

// The dirty item's steps, its item_done, then the clean merged item's removal (KAI-189), then the parent's finish.
const POINTS = ["intent", "before:archive", "after:archive", "before:move_to_trash", "after:move_to_trash", "before:detach", "after:detach", "before:delete_branch", "after:delete_branch", "before:item_done", "before:remove_worktree", "after:remove_worktree", "before:finish"];

cleanupCase("recovery after a kill at every journal point resumes forward to the same end state (M9-C13)", async (st, t) => {
  const f = await fixture(st, { agents: 2 });
  const [dirty, merged] = f.agents;
  // One squash-merged dirty item visits every step; one ancestor-merged clean item skips archive.
  commit(dirty.path, "w.txt", "w\n");
  git(f.repo.primary, "merge", "-q", "--squash", dirty.branch);
  git(f.repo.primary, "commit", "-q", "-m", "squash");
  writeFileSync(join(dirty.path, "pending.txt"), "uncommitted\n");
  const reachable = git(f.repo.primary, "rev-parse", `refs/heads/${dirty.branch}`);
  const crashAt = (point) => {
    const state = { fired: false };
    const rt = runtime(st, { faultPoint: (at) => { if (at === point && !state.fired) { state.fired = true; throw new InjectedCrash(at); } } });
    return Object.assign(rt, { state });
  };
  const first = crashAt(POINTS[0]);
  const plan = await first.preview({ task_id: f.seeded.task_id });
  assert.equal(plan.items.find((i) => i.workspace_id === dirty.workspace_id).steps.length, 5);
  assert.deepEqual(plan.items.find((i) => i.workspace_id === merged.workspace_id).steps, ["remove_worktree", "delete_branch", "end_sessions"]);
  const commandId = uuidv7();
  const openExecutes = async () => (await st.all("SELECT id, phase FROM operations WHERE kind = 'cleanup.execute' AND phase IN ('intended','applying','compensating','review')"));

  // The kill points come in journal order. Run 0 is the client's execute; every later run is a
  // restarted kairosd (fresh memory, no plan; same database and repository) whose recovery resumes
  // the previous kill and is itself killed at the next point. Each point is killed exactly once.
  for (const [i, point] of POINTS.entries()) {
    await t.test(`kill at ${point}`, async () => {
      const rt = i === 0 ? first : crashAt(point);
      const run = i === 0 ? rt.execute({ command_id: commandId, plan_id: plan.plan_id, plan_hash: plan.plan_hash }, "cli", UUID_V7) : rt.recover();
      await assert.rejects(run, InjectedCrash);
      assert.ok(rt.state.fired, `the kill point ${point} was reached`);
      const [parent] = await st.all("SELECT phase FROM operations WHERE kind = 'cleanup.execute' AND resource_id = ?", plan.plan_id);
      assert.notEqual(parent.phase, "applied", "the kill left the parent open");
      assert.deepEqual((await openExecutes()).map((o) => o.phase === parent.phase), [true], "recovery finds exactly this one open cleanup");
    });
  }

  const restarted = runtime(st);
  const recovered = await restarted.recover();
  assert.equal(recovered.executes, 1);
  await assertRetired(st, f, plan);
  assert.equal(git(f.repo.primary, "cat-file", "-t", reachable), "commit", "every pre-cleanup commit stays reachable");
  const archived = plan.items.find((i) => i.workspace_id === dirty.workspace_id).archive_ref;
  assert.equal(git(f.repo.primary, "show", `${archived}:pending.txt`), "uncommitted", "the dirty work is in the archive");
  assert.equal(git(f.repo.primary, "merge-base", "--is-ancestor", reachable, archived) === "", true);
  // The client's retry with the same command_id replays the receipt recovery wrote.
  const replay = await restarted.execute({ command_id: commandId, plan_id: plan.plan_id, plan_hash: plan.plan_hash }, "cli", UUID_V7);
  assert.equal(replay.receipt.replayed, true);
  assert.deepEqual(replay.items.map((i) => i.outcome).sort(), ["done", "done"]);
  assert.ok(merged);
});

cleanupCase("recovery stops for review when someone moved the branch after the preview", async (st) => {
  const f = await fixture(st);
  const a = f.agents[0];
  // Squash-merged with uncommitted work: KAI-189 trashes it (not clean), so it reaches detach.
  commit(a.path, "w.txt", "w\n");
  git(f.repo.primary, "merge", "-q", "--squash", a.branch);
  git(f.repo.primary, "commit", "-q", "-m", "squash");
  writeFileSync(join(a.path, "pending.txt"), "uncommitted\n");
  const crashing = runtime(st, { faultPoint: (at) => { if (at === "before:detach") throw new InjectedCrash(at); } });
  const plan = await crashing.preview({ task_id: f.seeded.task_id });
  await assert.rejects(exec(crashing, plan), InjectedCrash);
  const trash = plan.items[0].trash_path;
  commit(trash, "late.txt", "a commit in the trash\n");
  await runtime(st).recover();
  const [child] = await st.all("SELECT phase, outcome_json FROM operations WHERE kind = 'workspace.cleanup' AND resource_id = ?", a.workspace_id);
  assert.equal(child.phase, "review");
  assert.equal(JSON.parse(child.outcome_json).code, "R_DRIFT");
  assert.ok((await testGit().refOid(f.repo.primary, `refs/heads/${a.branch}`)) !== null, "nothing deleted after review");
  const [parent] = await st.all("SELECT phase FROM operations WHERE kind = 'cleanup.execute' AND resource_id = ?", plan.plan_id);
  assert.equal(parent.phase, "applied", "the parent ends once every child is terminal or in review");
});

cleanupCase("purge: held for 5 days (KAI-189); then removed when the archive verifies; kept for review when it does not (M9-C16)", async (st) => {
  const f = await fixture(st, { agents: 2 });
  const [keep, gone] = f.agents;
  writeFileSync(join(keep.path, "w.txt"), "dirty\n");
  writeFileSync(join(gone.path, "w.txt"), "dirty\n");
  let clock = Date.now();
  const rt = runtime(st, { now: () => clock });
  const plan = await rt.preview({ task_id: f.seeded.task_id });
  await exec(rt, plan);
  const trashed = Object.fromEntries(plan.items.map((i) => [i.workspace_id, i]));
  // finished_at comes from the storage clock; the hold is measured from it.
  const mine = (rows) => rows.filter((r) => r.workspace_id in trashed).map((r) => r.outcome);
  assert.deepEqual(mine(await rt.purgeExpired()), ["held", "held"]);
  clock += TRASH_HOLD_MS - 60_000;
  assert.deepEqual(mine(await rt.purgeExpired()), ["held", "held"], "0 purges before 5 days");

  git(f.repo.primary, "update-ref", "-d", trashed[gone.workspace_id].archive_ref);
  clock += 120_000;
  const crash = runtime(st, { now: () => clock, faultPoint: (at, p) => { if (at === "before:remove" && p?.workspace_id === keep.workspace_id) throw new InjectedCrash(at); } });
  await assert.rejects(crash.purgeExpired(), InjectedCrash);
  await runtime(st, { now: () => clock }).recover();
  // The crashed run either reached `gone` (now in review, so no longer a candidate) or stopped first.
  const done = await rt.purgeExpired();
  assert.ok(done.filter((d) => d.workspace_id in trashed).every((d) => d.workspace_id === gone.workspace_id && d.outcome === "review"), JSON.stringify(done.filter((d) => d.workspace_id in trashed)));
  const keepRow = await wsRow(st, keep.workspace_id, st);
  const goneRow = await wsRow(st, gone.workspace_id, st);
  assert.equal(keepRow.state, "purged");
  assert.equal(existsSync(trashed[keep.workspace_id].trash_path), false);
  assert.equal(existsSync(trashManifestPath(trashed[keep.workspace_id].trash_path)), false);
  assert.equal((await testGit().worktreeList(f.repo.commonDir)).some((w) => w.path === trashed[keep.workspace_id].trash_path), false);
  assert.ok(git(f.repo.primary, "rev-parse", trashed[keep.workspace_id].archive_ref), "the archive ref outlives the purge");
  assert.equal(goneRow.state, "trashed", "a missing archive keeps the trash");
  assert.ok(existsSync(trashed[gone.workspace_id].trash_path), "nothing removed without its archive");
  const [review] = await st.all("SELECT phase, outcome_json FROM operations WHERE kind = 'workspace.purge' AND resource_id = ?", gone.workspace_id);
  assert.equal(review.phase, "review");
  assert.equal(JSON.parse(review.outcome_json).code, "R_ARCHIVE_MISSING");
});

cleanupCase("task trigger: cleanupTask previews and executes; the sweep finds a closed task the trigger missed", async (st) => {
  const f = await fixture(st, { agents: 2, exit: false });
  const [first, second] = f.agents;
  await st.apply("session.trigger", { session_id: first.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason: "exited" }, exit: { code: 0, signal: null } });
  // The startup sweep with no closed task and no expired trash runs no Git and never takes the
  // repository mutex, so it cannot delay a launch's provisioning.
  const mutex = new RepoMutex();
  const held = [];
  const run = mutex.run.bind(mutex);
  mutex.run = (key, fn) => (held.push(key), run(key, fn));
  const idle = runtime(st, { mutex });
  assert.deepEqual(await idle.sweep({ uuid: uuidv7, pattern: UUID_V7 }), { swept: 0, purged: 0, next_due: null });
  assert.deepEqual(held, [], "an idle sweep never takes the repository mutex");
  const [task] = await st.all("SELECT revision FROM tasks WHERE id = ?", f.seeded.task_id);
  await st.run("task.update", { task_id: f.seeded.task_id, status: "resolved" }, { expected_revision: task.revision });
  const rt = runtime(st, { mutex });
  const out = await rt.cleanupTask(f.seeded.task_id, "cli", uuidv7, UUID_V7);
  const by = Object.fromEntries(out.items.map((i) => [i.workspace_id, `${i.outcome}:${i.code}`]));
  assert.equal(by[first.workspace_id], "done:null");
  assert.deepEqual(held, [f.repo.commonDir], "the control: executing a cleanup takes the mutex once per item it runs");
  assert.equal(by[second.workspace_id], "skipped:R_LIVE_SESSION", "cleanup never ends an agent");
  await st.apply("session.trigger", { session_id: second.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason: "exited" }, exit: { code: 0, signal: null } });
  const opsBefore = (await st.all("SELECT count(*) AS n FROM operations WHERE kind = 'cleanup.execute'"))[0].n;
  await st.sql("UPDATE sessions SET ended = NULL, exit_json = NULL, state = 'running' WHERE id = ?", second.session_id);
  const refusedOnly = await rt.cleanupTask(f.seeded.task_id, "cli", uuidv7, UUID_V7);
  assert.deepEqual(refusedOnly.items.map((i) => `${i.outcome}:${i.code}`), ["skipped:R_LIVE_SESSION"]);
  assert.equal((await st.all("SELECT count(*) AS n FROM operations WHERE kind = 'cleanup.execute'"))[0].n, opsBefore, "an all-refused plan journals nothing");
  await st.apply("session.trigger", { session_id: second.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason: "exited" }, exit: { code: 0, signal: null } });
  const swept = await rt.sweep({ uuid: uuidv7, pattern: UUID_V7 });
  assert.ok(swept.swept >= 1);
  assert.equal((await wsRow(st, second.workspace_id)).state, "purged", "merged and clean: removed at once");
  assert.equal(execFileSync(GIT_PATH, ["for-each-ref", "refs/heads/kairos/"], { cwd: f.repo.primary, encoding: "utf8" }), "", "both merged branches are gone");
  assert.equal(MACHINE.length > 0, true);
});
});
