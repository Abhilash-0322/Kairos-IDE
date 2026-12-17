// KAI-189 (the maintainer, 2026-12-11; M9 section 6.4): the worktree rule on task completion, over real
// storage workers and real Git in scratch repositories, with an injected clock.
// - Integrated and clean: removed at once (`git worktree remove`, branch deleted, row `purged`).
// - Unmerged or dirty: stays in place 48 hours after completion, then archived and trashed; the
//   trash is purged 5 days later.
// - Reopening within the 48 hours cancels it; closing again restarts the clock; a restarted
//   kairosd (a new runtime, nothing in memory) computes the same hold and finishes a killed trashing.
// - Trash staged under the old rule: merged and clean purges now, anything else keeps its 7 days.
// - A deleted repository is refused R_MISSING and recorded `missing` (the root cause of the
//   sweep's "git worktree list exited null"); Git reports a spawn failure as such.
// - The automatic cleanup fetches origin first, so work merged only on the remote counts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { GitError, RepoMutex, branchName, taskSlug, trashManifestPath, worktreePath } from "@kairos/git";
import { UUID_V7, openStorage, uuidv7 } from "@kairos/storage";
import { CLEANUP_HANDLER_MODULE, CleanupRuntime, InjectedCrash, LEGACY_TRASH_HOLD_MS, TRASH_HOLD_MS, UNMERGED_HOLD_MS } from "../dist/cleanup/runtime.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { createRemoteSource, integrationTargets } from "../dist/workspace/remote.js";
import { TEST_MODULE, meta } from "./identity-helpers.mjs";
import { createBody, fakeHost, makePipeline, migrationsWithPending, seedRepo } from "./launch-helpers.mjs";
import { GIT_PATH, git, makeRepo, scratch, testGit } from "../../../packages/git/test/helpers.mjs";

const INSTALL = "install-test";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const cleanups = [];
after(() => {
  for (const c of cleanups) c();
});

async function openStore() {
  const migrations = migrationsWithPending();
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "kairos-hold-"));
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

function holdCase(name, fn) {
  test(name, async (t) => {
    const st = await openStore();
    try {
      await fn(st, t);
    } finally {
      await st.close();
    }
  });
}

/** A new runtime is a restarted kairosd: nothing in memory, the same database and repository. */
function runtime(st, extra = {}) {
  const traces = [];
  const rt = new CleanupRuntime({ storage: st.storage, git: testGit(), mutex: new RepoMutex(), installId: INSTALL, newId: uuidv7, trace: (event, fields) => traces.push({ event, ...fields }), ...extra });
  return Object.assign(rt, { traces });
}

async function fixture(st, { agents = 1, exit = true, origin = false } = {}) {
  const s = scratch("kairos-hold-fx-");
  cleanups.push(s.cleanup);
  const repo = makeRepo(s.dir);
  let bare = null;
  if (origin) {
    bare = join(s.dir, "origin.git");
    execFileSync(GIT_PATH, ["clone", "-q", "--bare", repo.primary, bare]);
    git(repo.primary, "remote", "add", "origin", bare);
    git(repo.primary, "fetch", "-q", "origin");
  }
  const seeded = await seedRepo(st, repo);
  const [task] = await st.all("SELECT key FROM tasks WHERE id = ?", seeded.task_id);
  const { pipeline } = makePipeline(st, { host: fakeHost() });
  const out = [];
  for (let i = 0; i < agents; i += 1) {
    const res = await pipeline.create(createBody(seeded));
    const [row] = await st.all("SELECT * FROM sessions WHERE id = ?", res.session_id);
    if (exit) await st.apply("session.trigger", { session_id: res.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason: "exited" }, exit: { code: 0, signal: null } });
    const slug = taskSlug(task.key, seeded.task_id);
    out.push({ workspace_id: row.workspace_id, session_id: res.session_id, agent_id: res.agent_id, path: worktreePath(repo.primary, slug, res.agent_id), branch: branchName(slug, res.agent_id) });
  }
  return { s, repo, bare, seeded, agents: out };
}

const wsRow = async (st, id) => (await st.all("SELECT * FROM workspaces WHERE id = ?", id))[0];
const commit = (path, file, text) => {
  writeFileSync(join(path, file), text);
  git(path, "add", file);
  git(path, "commit", "-q", "-m", file);
  return git(path, "rev-parse", "HEAD");
};
async function setStatus(st, taskId, status) {
  const [task] = await st.all("SELECT revision FROM tasks WHERE id = ?", taskId);
  await st.run("task.update", { task_id: taskId, status }, { expected_revision: task.revision });
  // The hold's clock: the latest task.updated event that closed the task.
  const [ev] = await st.all("SELECT occurred_at FROM events WHERE aggregate_id = ? AND type = 'task.updated' ORDER BY seq DESC LIMIT 1", taskId);
  return ev.occurred_at;
}
const outcomes = (items) => Object.fromEntries(items.map((i) => [i.workspace_id, `${i.outcome}:${i.code}`]));
const sweep = (rt) => rt.sweep({ uuid: uuidv7, pattern: UUID_V7 });
const cleanupTask = (rt, taskId) => rt.cleanupTask(taskId, "kairosd", uuidv7, UUID_V7);

describe("KAI-189 worktree rule", { concurrency: 3 }, () => {
holdCase("three paths: merged and clean removed at once; unmerged and dirty held 48 h, then trashed; trash purged 5 days later", async (st) => {
  assert.equal(UNMERGED_HOLD_MS, 48 * HOUR);
  assert.equal(TRASH_HOLD_MS, 5 * DAY);
  const f = await fixture(st, { agents: 3 });
  const [clean, unmerged, dirty] = f.agents;
  const tip = commit(unmerged.path, "feature.txt", "feature\n");
  writeFileSync(join(dirty.path, "notes.md"), "untracked\n");
  const closedAt = await setStatus(st, f.seeded.task_id, "resolved");
  let clock = closedAt + 60_000;
  const rt = runtime(st, { now: () => clock });

  // On completion: the merged, clean worktree goes at once; the other two stay where they are.
  const first = await cleanupTask(rt, f.seeded.task_id);
  const by = outcomes(first.items);
  assert.equal(by[clean.workspace_id], "done:null");
  assert.equal(by[unmerged.workspace_id], "skipped:R_HELD");
  assert.equal(by[dirty.workspace_id], "skipped:R_HELD");
  assert.equal(first.held_until, closedAt + UNMERGED_HOLD_MS);
  assert.equal((await wsRow(st, clean.workspace_id)).state, "purged");
  assert.equal(existsSync(clean.path), false);
  assert.equal(await testGit().refOid(f.repo.primary, `refs/heads/${clean.branch}`), null);
  assert.equal(existsSync(join(f.repo.primary, ".worktrees", ".trash")), false, "nothing went to the trash");
  for (const w of [unmerged, dirty]) {
    assert.equal((await wsRow(st, w.workspace_id)).state, "ready");
    assert.ok(existsSync(w.path), `${w.path} stays in place`);
  }
  assert.ok(existsSync(join(dirty.path, "notes.md")));
  assert.ok(rt.traces.some((x) => x.event === "cleanup.held"));
  const preview = await rt.preview({ task_id: f.seeded.task_id }, { hold: true });
  for (const i of preview.items) {
    assert.equal(i.refused, "R_HELD");
    assert.equal(i.held_until, new Date(closedAt + UNMERGED_HOLD_MS).toISOString());
    assert.equal(i.disposal, "trash");
  }
  assert.deepEqual((await rt.preview({ task_id: f.seeded.task_id })).items.map((i) => i.refused), [null, null], "a manual preview holds nothing");

  // One hour before the end of the hold: still held; the sweep reports the deadline to wake for.
  clock = closedAt + UNMERGED_HOLD_MS - HOUR;
  const early = await sweep(rt);
  assert.equal(early.swept, 0);
  assert.equal(early.next_due, new Date(closedAt + UNMERGED_HOLD_MS).toISOString());
  assert.ok(existsSync(unmerged.path) && existsSync(dirty.path));

  // Past 48 hours: archived, moved to the trash; the unmerged branch is kept.
  clock = closedAt + UNMERGED_HOLD_MS + 1_000;
  const late = await sweep(rt);
  assert.equal(late.swept, 1);
  const trashed = {};
  for (const w of [unmerged, dirty]) {
    const row = await wsRow(st, w.workspace_id);
    assert.equal(row.state, "trashed");
    assert.equal(existsSync(w.path), false);
    assert.ok(existsSync(row.trash_path));
    const manifest = JSON.parse(readFileSync(trashManifestPath(row.trash_path), "utf8"));
    assert.equal(Date.parse(manifest.purge_after) - Date.parse(manifest.staged_at), TRASH_HOLD_MS);
    assert.ok(manifest.archive_ref.startsWith("refs/kairos/archive/"));
    trashed[w.workspace_id] = { ...row, archive_ref: manifest.archive_ref };
  }
  assert.equal(git(f.repo.primary, "rev-parse", trashed[unmerged.workspace_id].archive_ref), tip);
  assert.equal(git(f.repo.primary, "show", `${trashed[dirty.workspace_id].archive_ref}:notes.md`), "untracked");
  assert.equal(git(f.repo.primary, "rev-parse", `refs/heads/${unmerged.branch}`), tip, "the unmerged branch is kept");

  // Purged 5 days after trashing (finished_at is the storage clock's), not before.
  const [{ trashed_at }] = await st.all("SELECT max(finished_at) AS trashed_at FROM operations WHERE kind = 'workspace.cleanup' AND phase = 'applied'");
  clock = trashed_at + TRASH_HOLD_MS - 60_000;
  const held = await rt.purgeExpired();
  assert.deepEqual(held.map((p) => p.outcome), ["held", "held"]);
  assert.equal((await sweep(rt)).next_due, held.map((p) => p.purge_after).sort()[0]);
  clock = trashed_at + TRASH_HOLD_MS + 60_000;
  assert.deepEqual((await rt.purgeExpired()).map((p) => p.outcome), ["purged", "purged"]);
  for (const w of [unmerged, dirty]) {
    assert.equal((await wsRow(st, w.workspace_id)).state, "purged");
    assert.equal(existsSync(trashed[w.workspace_id].trash_path), false);
    assert.ok(git(f.repo.primary, "rev-parse", trashed[w.workspace_id].archive_ref), "the archive ref outlives the purge");
  }
  assert.deepEqual(await sweep(rt), { swept: 0, purged: 0, next_due: null });
});

holdCase("reopen within 48 h cancels the trashing; closing again restarts the clock; a restarted kairosd keeps the hold and finishes a killed trashing", async (st) => {
  const f = await fixture(st);
  const [a] = f.agents;
  commit(a.path, "work.txt", "unmerged\n");
  const closedAt = await setStatus(st, f.seeded.task_id, "resolved");
  let clock = closedAt + HOUR;
  const rt = runtime(st, { now: () => clock });
  assert.equal(outcomes((await cleanupTask(rt, f.seeded.task_id)).items)[a.workspace_id], "skipped:R_HELD");

  // Reopened: the task is no longer closed, so nothing is planned, even long after the 48 hours.
  await setStatus(st, f.seeded.task_id, "in-progress");
  assert.deepEqual(await st.storage.query("cleanup.closed_tasks"), []);
  clock = closedAt + UNMERGED_HOLD_MS + DAY;
  assert.deepEqual(await sweep(rt), { swept: 0, purged: 0, next_due: null });
  assert.equal((await wsRow(st, a.workspace_id)).state, "ready");
  assert.ok(existsSync(join(a.path, "work.txt")), "the reopened task's worktree is untouched");

  // Closed again: the 48 hours start from the new completion.
  const reclosed = await setStatus(st, f.seeded.task_id, "cancelled");
  assert.ok(reclosed >= closedAt);
  clock = reclosed + HOUR;
  const restarted = runtime(st, { now: () => clock });
  const again = await cleanupTask(restarted, f.seeded.task_id);
  assert.equal(outcomes(again.items)[a.workspace_id], "skipped:R_HELD");
  assert.equal(again.held_until, reclosed + UNMERGED_HOLD_MS, "the hold comes from SQLite, so a restart computes the same deadline");

  // Past the new deadline, kairosd dies after the move; the next kairosd's recovery finishes it.
  clock = reclosed + UNMERGED_HOLD_MS + 1_000;
  const dying = runtime(st, { now: () => clock, faultPoint: (at) => { if (at === "after:move_to_trash") throw new InjectedCrash(at); } });
  await assert.rejects(cleanupTask(dying, f.seeded.task_id), InjectedCrash);
  const [open] = await st.all("SELECT phase, step FROM operations WHERE kind = 'workspace.cleanup' AND resource_id = ?", a.workspace_id);
  assert.equal(open.phase, "applying");
  const next = runtime(st, { now: () => clock });
  assert.equal((await next.recover()).executes, 1);
  const row = await wsRow(st, a.workspace_id);
  assert.equal(row.state, "trashed");
  assert.ok(existsSync(trashManifestPath(row.trash_path)));
  assert.deepEqual(await st.all("SELECT id FROM operations WHERE kind IN ('cleanup.execute','workspace.cleanup') AND phase <> 'applied'"), []);
});

holdCase("trash staged before KAI-189: merged and clean is purged now; anything else keeps its 7 days", async (st) => {
  const f = await fixture(st, { agents: 2 });
  const [wasClean, unmerged] = f.agents;
  for (const w of f.agents) writeFileSync(join(w.path, "w.txt"), "dirty\n");
  let clock = Date.now();
  const rt = runtime(st, { now: () => clock });
  const plan = await rt.preview({ task_id: f.seeded.task_id });
  await rt.execute({ command_id: uuidv7(), plan_id: plan.plan_id, plan_hash: plan.plan_hash }, "cli", UUID_V7);
  // Rewrite both payloads as the old rule journaled them (no disposal, no purge_hold_ms); the
  // first is what the old rule trashed although it was merged and clean.
  for (const w of f.agents) await st.sql("UPDATE operations SET recovery_payload = json_remove(recovery_payload, '$.disposal', '$.purge_hold_ms') WHERE kind = 'workspace.cleanup' AND resource_id = ?", w.workspace_id);
  await st.sql("UPDATE operations SET recovery_payload = json_set(recovery_payload, '$.clean', json('true'), '$.merged', json('true')) WHERE kind = 'workspace.cleanup' AND resource_id = ?", wasClean.workspace_id);
  const [{ trashed_at }] = await st.all("SELECT finished_at AS trashed_at FROM operations WHERE kind = 'workspace.cleanup' AND resource_id = ?", unmerged.workspace_id);
  clock = trashed_at + 60_000;
  const by = Object.fromEntries((await rt.purgeExpired()).map((p) => [p.workspace_id, p]));
  assert.equal(by[wasClean.workspace_id].outcome, "purged");
  assert.equal(by[unmerged.workspace_id].outcome, "held");
  assert.equal(Date.parse(by[unmerged.workspace_id].purge_after), trashed_at + LEGACY_TRASH_HOLD_MS);
  clock = trashed_at + TRASH_HOLD_MS + 60_000;
  assert.equal((await rt.purgeExpired())[0].outcome, "held", "5 days is not enough for old-rule trash");
  clock = trashed_at + LEGACY_TRASH_HOLD_MS + 60_000;
  assert.equal((await rt.purgeExpired())[0].outcome, "purged");
});

holdCase("a deleted repository: refused R_MISSING without running Git, recorded missing, and the sweep stops failing", async (st) => {
  const f = await fixture(st, { agents: 2 });
  await setStatus(st, f.seeded.task_id, "resolved");
  rmSync(f.repo.primary, { recursive: true, force: true });
  // The root cause: Git spawned with a deleted cwd failed with spawn ENOENT, reported "exited null".
  const failure = await testGit().worktreeList(f.repo.commonDir).then(() => null, (e) => e);
  assert.ok(failure instanceof GitError);
  assert.match(failure.message, /^git worktree list could not start \(ENOENT\)$/);
  assert.equal(failure.details.error_class, "spawn");
  assert.equal(failure.details.spawn_error, "ENOENT");

  const rt = runtime(st);
  const out = await sweep(rt);
  assert.deepEqual(out, { swept: 0, purged: 0, next_due: null });
  assert.equal(rt.traces.filter((x) => x.event === "cleanup.sweep_failed").length, 0, "no more sweep failures");
  for (const w of f.agents) assert.equal((await wsRow(st, w.workspace_id)).state, "missing");
  assert.equal(rt.traces.filter((x) => x.event === "cleanup.repository_missing").length, 2);
  assert.deepEqual(await st.storage.query("cleanup.closed_tasks"), [], "the task no longer comes back every sweep");
});

holdCase("the automatic cleanup fetches origin first: work merged only on the remote is removed at once; an unreachable remote only traces", async (st) => {
  const f = await fixture(st, { origin: true });
  const [a] = f.agents;
  commit(a.path, "feature.txt", "feature\n");
  git(f.repo.primary, "push", "-q", "origin", a.branch);
  // Someone else merges it on the remote.
  const other = join(f.s.dir, "other");
  execFileSync(GIT_PATH, ["clone", "-q", f.bare, other]);
  git(other, "merge", "-q", "--no-ff", "-m", "merge", `origin/${a.branch}`);
  git(other, "push", "-q", "origin", "main");
  await setStatus(st, f.seeded.task_id, "resolved");

  const remote = createRemoteSource({ storage: st.storage, installId: INSTALL, gitPath: GIT_PATH, env: process.env });
  const refreshed = [];
  const targets = { integrationTargets: (repo) => integrationTargets(repo) };
  const offline = runtime(st, targets);
  assert.equal((await offline.preview({ task_id: f.seeded.task_id })).items[0].merged, false, "the control: without a fetch, origin/main is stale");

  const broken = runtime(st, { ...targets, refresh: async () => { throw Object.assign(new Error("could not reach origin"), { code: "E_GIT_FAILED" }); } });
  const held = await cleanupTask(broken, f.seeded.task_id);
  assert.equal(outcomes(held.items)[a.workspace_id], "skipped:R_HELD", "unreachable: judged on local refs");
  assert.ok(broken.traces.some((x) => x.event === "cleanup.fetch_skipped" && x.code === "E_GIT_FAILED"));

  const rt = runtime(st, { ...targets, refresh: async (repo) => { refreshed.push(repo.id); await remote.refreshIntegration(repo); } });
  const out = await cleanupTask(rt, f.seeded.task_id);
  assert.equal(outcomes(out.items)[a.workspace_id], "done:null");
  assert.deepEqual(refreshed, [f.seeded.repository_id], "one fetch per repository");
  assert.equal((await wsRow(st, a.workspace_id)).state, "purged");
  assert.equal(existsSync(a.path), false);
  assert.equal(await testGit().refOid(f.repo.primary, `refs/heads/${a.branch}`), null, "the branch merged on origin is deleted locally");
});

holdCase("a closed task's idle agent becomes an exit-when-done candidate; a busy one never does", async (st) => {
  const f = await fixture(st, { agents: 3, exit: false });
  const [idle, busy, idleOpen] = f.agents;
  for (const w of [idle, idleOpen]) await st.apply("session.trigger", { session_id: w.session_id, runtime_epoch: 1, trigger: { kind: "status", to: "waiting_input", source: "hook" } });
  const candidates = async () => (await st.storage.query("launch.idle_candidates", { now: Date.now() })).map((c) => [c.session_id, c.idle_exit_minutes, c.source, c.question, c.task_id]);
  assert.deepEqual(await candidates(), [], "an open task's sessions without the option are never candidates");
  await setStatus(st, f.seeded.task_id, "resolved");
  const list = await candidates();
  assert.deepEqual(list.map((c) => c[0]).sort(), [idle.session_id, idleOpen.session_id].sort(), "only sessions waiting for input; the running one is mid-turn");
  for (const c of list) assert.deepEqual(c.slice(1), [0, "task_closed", false, f.seeded.task_id]);
  assert.ok(busy);
  // While the agent is still live, cleanup refuses its worktree; once it exits, cleanup runs.
  const rt = runtime(st);
  assert.equal(outcomes((await cleanupTask(rt, f.seeded.task_id)).items)[idle.workspace_id], "skipped:R_LIVE_SESSION");
  await st.apply("session.trigger", { session_id: idle.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason: "exited" }, exit: { code: 0, signal: null } });
  assert.equal(outcomes((await cleanupTask(rt, f.seeded.task_id)).items)[idle.workspace_id], "done:null");
});
});
