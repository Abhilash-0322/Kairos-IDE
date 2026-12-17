// Pipeline P1 (outline 1.7, KAI-040) against real storage workers and real Git in scratch
// repositories, with a scripted PTY host. Criteria: the outline gate (an ambiguous spawn never
// duplicates an agent; a failed launch leaves a visible failed session with remediation), M9-C6,
// M9-C10, M9-C18, M5-C12, M6-C12, M4-C16, M8-C12/C15 (launch path).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { isId } from "@kairos/domain";
import { branchName, readMarker, taskSlug, worktreePath } from "@kairos/git";
import { uuidv7 } from "@kairos/storage";
import { createBody, fakeHost, kspCode, makePipeline, makeRepo, openLaunchStore, scratch, seedRepo, testGit } from "./launch-helpers.mjs";
import { git, refs as refList, treeHash } from "../../../packages/git/test/helpers.mjs";

const refs = (primary) => Object.fromEntries(refList(primary).split("\n").filter(Boolean).map((line) => line.split(" ")));

const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");

let store;
const cleanups = [];
before(async () => {
  store = await openLaunchStore();
});
after(async () => {
  await store.close();
  for (const c of cleanups) c();
});

async function fixture(options = {}) {
  const s = scratch("kairos-launch-repo-");
  cleanups.push(s.cleanup);
  const repo = makeRepo(s.dir);
  const extra = options.second ? [makeRepo(s.dir, "second")] : [];
  const seeded = await seedRepo(store, repo, { repositories: [repo, ...extra] });
  const [task] = await store.all("SELECT key FROM tasks WHERE id = ?", seeded.task_id);
  return { repo, seeded, key: task.key, dir: s.dir };
}

const planned = (f, agentId) => {
  const slug = taskSlug(f.key, f.seeded.task_id);
  return { path: worktreePath(f.repo.primary, slug, agentId), branch: branchName(slug, agentId) };
};

const ops = (parentId) => store.all("SELECT kind, phase, step, recovery_payload FROM operations WHERE id = ? OR parent_id = ? ORDER BY kind", parentId, parentId);
const sessionRow = async (id) => (await store.all("SELECT * FROM sessions WHERE id = ?", id))[0];
const launchOf = async (sessionId) => (await store.all("SELECT parent_id FROM operations WHERE kind = 'session.spawn' AND resource_id = ?", sessionId))[0].parent_id;
const worktrees = (repo) => git(repo.primary, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length;

test("P1 end to end: intent, worktree and branch, launch spec, tokens, one spawn, receipt; replay and conflict", async () => {
  const f = await fixture();
  const before = { tree: treeHash(f.repo.primary), head: git(f.repo.primary, "rev-parse", "HEAD"), index: readFileSync(join(f.repo.commonDir, "index")) };
  const refsBefore = refs(f.repo.primary);
  const host = fakeHost();
  const ksp = "k".repeat(64);
  const { pipeline, tokens } = makePipeline(store, { host, baseEnv: { PATH: process.env.PATH, HOME: "/home/fixture", TERM: "xterm-256color", KAIROS_KSP_TOKEN: ksp, KAIROS_REPORT_TOKEN: "stale", SECRET_THING: "x" } });
  const body = createBody(f.seeded);
  const res = await pipeline.create(body);

  assert.equal(res.created, true);
  assert.ok(isId(res.agent_id) && isId(res.session_id));
  assert.equal(res.runtime_epoch, 1);
  assert.deepEqual(Object.keys(res.receipt).sort(), ["command_id", "committed_at", "input_hash", "replayed", "type"]);
  assert.equal(res.receipt.replayed, false);
  assert.match(res.receipt.committed_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

  // M9-C3 path and branch; the branch starts at the integration ref.
  const { path, branch } = planned(f, res.agent_id);
  assert.equal(host.spawns.length, 1);
  const spawn = host.spawns[0];
  assert.equal(spawn.cwd, path);
  assert.deepEqual(spawn.argv, body.provider_options.argv);
  assert.equal(git(f.repo.primary, "rev-parse", `refs/heads/${branch}`), f.repo.head);
  assert.equal(git(path, "rev-parse", "--abbrev-ref", "HEAD"), branch);
  const marker = readMarker(git(path, "rev-parse", "--absolute-git-dir"));
  assert.equal(marker.install_id, "install-test");

  // M4-C16: the report token only in KAIROS_REPORT_TOKEN, stored only as its hash; ksp.token never reaches the agent.
  const row = await sessionRow(res.session_id);
  assert.equal(row.state, "running");
  assert.match(spawn.env.KAIROS_REPORT_TOKEN, /^[0-9a-f]{64}$/);
  assert.equal(sha(spawn.env.KAIROS_REPORT_TOKEN), row.report_token_hash);
  assert.match(row.hook_token_hash, /^[0-9a-f]{64}$/);
  assert.notEqual(row.hook_token_hash, row.report_token_hash);
  assert.ok(!Object.values(spawn.env).includes(ksp), "ksp.token is not in the agent environment");
  assert.ok(!("KAIROS_KSP_TOKEN" in spawn.env) && !("SECRET_THING" in spawn.env));
  assert.ok(!spawn.argv.some((a) => a.includes(spawn.env.KAIROS_REPORT_TOKEN)), "the report token is not in argv");
  assert.equal(spawn.env.KAIROS_SESSION_ID, res.session_id);
  assert.deepEqual(tokens.runtimeToken(row.report_token_hash), { kind: "report", task_id: f.seeded.task_id, agent_id: res.agent_id, session_id: res.session_id, runtime_epoch: 1 });
  assert.equal(tokens.runtimeToken(row.hook_token_hash).kind, "hook");

  // The journal: every operation ended applied; the stored launch holds no token.
  const parentId = await launchOf(res.session_id);
  const rows = await ops(parentId);
  assert.deepEqual(rows.map((r) => [r.kind, r.phase]), [["agent.launch", "applied"], ["session.spawn", "applied"], ["workspace.provision", "applied"]]);
  const all = JSON.stringify(await store.all("SELECT * FROM operations")) + JSON.stringify(await store.all("SELECT * FROM events"));
  assert.ok(!all.includes(spawn.env.KAIROS_REPORT_TOKEN), "no plaintext token in operations or events");
  const stored = JSON.parse(rows.find((r) => r.kind === "session.spawn").recovery_payload).launch;
  assert.deepEqual(stored.argv, body.provider_options.argv);
  assert.deepEqual(stored.runtime, { provider: "generic", version: null, hooks: "none", hook_problems: [] });

  // Replay and conflict (M4 section 7.3; M5 section 5.2).
  const again = await pipeline.create(body);
  assert.equal(again.session_id, res.session_id);
  assert.equal(again.receipt.replayed, true);
  assert.equal(host.spawns.length, 1);
  assert.equal(await kspCode(pipeline.create({ ...body, cols: 81 })), "E_IDEMPOTENCY_CONFLICT");

  // M9-C10: the primary checkout is unchanged; refs changed only under refs/heads/kairos/; one exclude line.
  assert.equal(treeHash(f.repo.primary), before.tree);
  assert.equal(git(f.repo.primary, "rev-parse", "HEAD"), before.head);
  assert.deepEqual(readFileSync(join(f.repo.commonDir, "index")), before.index);
  const refsAfter = refs(f.repo.primary);
  const changed = [...new Set([...Object.keys(refsBefore), ...Object.keys(refsAfter)])].filter((r) => refsBefore[r] !== refsAfter[r]);
  assert.deepEqual(changed, [`refs/heads/${branch}`]);
  const exclude = readFileSync(join(f.repo.commonDir, "info", "exclude"), "utf8");
  assert.equal(exclude.split("\n").filter((l) => l === "/.worktrees/").length, 1);
});

test("M5-C12: the intent, the applying commit, and both token hashes are durable before pty.spawn reaches the host", async () => {
  const f = await fixture();
  let seen = null;
  const host = fakeHost({
    answer: async (body) => {
      const [s] = await store.all("SELECT state, hook_token_hash, report_token_hash FROM sessions WHERE id = ?", body.session_id);
      const phases = await store.all("SELECT o.kind, o.phase FROM operations o WHERE o.kind = 'session.spawn' AND o.resource_id = ?", body.session_id);
      seen = { state: s.state, hashed: s.hook_token_hash !== null && s.report_token_hash !== null, spawn: phases[0].phase };
      return { ok: true, body: { state: "running" } };
    },
  });
  const { pipeline } = makePipeline(store, { host });
  await pipeline.create(createBody(f.seeded));
  assert.deepEqual(seen, { state: "starting", hashed: true, spawn: "applying" });
});

test("outline gate: a spawn whose answer was lost but landed is adopted on retry, never re-sent", async () => {
  const f = await fixture();
  const host = fakeHost({ answer: async () => "lost", landed: true });
  const { pipeline } = makePipeline(store, { host });
  const body = createBody(f.seeded);
  assert.equal(await kspCode(pipeline.create(body)), "E_HOST_LOST");
  const res = await pipeline.create(body);
  assert.equal(res.receipt.replayed, false);
  assert.equal((await sessionRow(res.session_id)).state, "running");
  assert.equal(host.spawns.length, 1, "exactly one pty.spawn for the key");
  assert.equal((await store.all("SELECT count(*) AS n FROM agents WHERE task_id = ?", f.seeded.task_id))[0].n, 1, "one agent");
});

test("outline gate: a lost spawn the host does not run fails visibly with remediation, never re-sent", async () => {
  const f = await fixture();
  const host = fakeHost({ answer: async () => "lost", landed: false });
  const { pipeline } = makePipeline(store, { host });
  const body = createBody(f.seeded);
  assert.equal(await kspCode(pipeline.create(body)), "E_HOST_LOST");
  let failure;
  await pipeline.create(body).catch((e) => (failure = e.error));
  assert.equal(failure.code, "E_SPAWN_FAILED");
  assert.match(failure.details.remediation, /not retried/);
  const row = await sessionRow(failure.details.session_id);
  assert.equal(row.state, "failed");
  assert.match(row.remediation, /not retried/);
  assert.equal(row.hook_token_hash, null);
  assert.equal(row.report_token_hash, null);
  assert.equal(host.spawns.length, 1);
  // The outcome is receipted: a third call replays it.
  assert.equal(await kspCode(pipeline.create(body)), "E_SPAWN_FAILED");
  assert.equal(host.spawns.length, 1);
});

test("M1 rows 13 and 14 across a restart: recovery adopts or fails, and sends 0 spawns", async () => {
  const f = await fixture();
  const results = [];
  for (const landed of [true, false]) {
    const host = fakeHost({ answer: async () => "lost", landed });
    const first = makePipeline(store, { host });
    const body = createBody(f.seeded);
    assert.equal(await kspCode(first.pipeline.create(body)), "E_HOST_LOST");
    // A new pipeline is a restarted kairosd: tokens are gone from memory; only the journal and the host remain.
    const restarted = makePipeline(store, { host: landed ? host : null });
    await restarted.pipeline.recover();
    const [receipt] = await store.all("SELECT result_json FROM command_receipts WHERE command_id = ?", body.command_id);
    results.push({ landed, spawns: host.spawns.length, result: JSON.parse(receipt.result_json) });
  }
  assert.equal(results[0].spawns, 1);
  assert.equal((await sessionRow(results[0].result.session_id)).state, "running");
  assert.equal(results[1].spawns, 1);
  assert.equal(results[1].result.error.code, "E_SPAWN_FAILED");
  const failed = await sessionRow(results[1].result.error.details.session_id);
  assert.equal(failed.state, "failed");
  assert.ok(failed.remediation.length > 0);
});

test("a host refusal fails the session with remediation and a receipt", async () => {
  const f = await fixture();
  const host = fakeHost({ answer: async () => ({ ok: false, error: { code: "E_SPAWN_FAILED", message: "exec failed", retryable: false } }) });
  const { pipeline } = makePipeline(store, { host });
  const body = createBody(f.seeded);
  let failure;
  await pipeline.create(body).catch((e) => (failure = e.error));
  assert.equal(failure.code, "E_SPAWN_FAILED");
  const row = await sessionRow(failure.details.session_id);
  assert.equal(row.state, "failed");
  assert.ok(row.remediation.length > 0);
  // The workspace stays assigned and ready, for an explicit relaunch (M9 section 6.2).
  const [ws] = await store.all("SELECT state FROM workspaces WHERE id = ?", row.workspace_id);
  assert.equal(ws.state, "ready");
});

test("provisioning is judged by what exists: a failing post-checkout hook still provisions", async () => {
  const f = await fixture();
  const hook = join(f.repo.commonDir, "hooks", "post-checkout");
  mkdirSync(join(f.repo.commonDir, "hooks"), { recursive: true });
  writeFileSync(hook, "#!/bin/sh\nexit 3\n");
  chmodSync(hook, 0o755);
  const host = fakeHost();
  const { pipeline } = makePipeline(store, { host });
  const res = await pipeline.create(createBody(f.seeded));
  assert.equal((await sessionRow(res.session_id)).state, "running");
  assert.ok(existsSync(planned(f, res.agent_id).path));
});

test("an occupied path fails the launch with remediation and leaves the path alone", async () => {
  const f = await fixture();
  const agentId = uuidv7();
  const { path } = planned(f, agentId);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "keep.txt"), "not Kairos's\n");
  const host = fakeHost();
  let first = true;
  const { pipeline } = makePipeline(store, { host, newId: () => (first ? ((first = false), agentId) : uuidv7()) });
  let failure;
  await pipeline.create(createBody(f.seeded)).catch((e) => (failure = e.error));
  assert.equal(failure.code, "E_SPAWN_FAILED");
  assert.equal(failure.details.cause, "E_PATH_OCCUPIED");
  const row = await sessionRow(failure.details.session_id);
  assert.equal(row.state, "failed");
  assert.ok(row.remediation.length > 0);
  assert.equal(readFileSync(join(path, "keep.txt"), "utf8"), "not Kairos's\n");
  assert.equal(host.spawns.length, 0);
  const [ws] = await store.all("SELECT state FROM workspaces WHERE id = ?", row.workspace_id);
  assert.equal(ws.state, "failed");
});

test("M6-C12: a failed context selection never blocks the launch", async () => {
  const f = await fixture();
  const host = fakeHost();
  const { pipeline, traces } = makePipeline(store, { host, context: async () => { throw new Error("injected selection failure"); } });
  const res = await pipeline.create(createBody(f.seeded));
  assert.equal((await sessionRow(res.session_id)).state, "running");
  const [op] = await store.all("SELECT recovery_payload FROM operations WHERE kind = 'session.spawn' AND resource_id = ?", res.session_id);
  const stored = JSON.parse(op.recovery_payload).launch;
  assert.ok(stored.notices.some((n) => n.includes("launch context selection failed")));
  assert.deepEqual(stored.context, { characters: 0, estimated_tokens: 0 });
  assert.ok(traces.some((t) => t.event === "launch.context_failed"));
});

test("E_IN_PROGRESS past the wait; the launch goes on and a retry returns its outcome", async () => {
  const f = await fixture();
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const host = fakeHost({ answer: async () => (await gate, { ok: true, body: { state: "running" } }) });
  const { pipeline } = makePipeline(store, { host, waitMs: 20 });
  const body = createBody(f.seeded);
  assert.equal(await kspCode(pipeline.create(body)), "E_IN_PROGRESS");
  release();
  // E_IN_PROGRESS's contract: retry with the same command_id until the outcome arrives. The drive
  // still has real Git work to do after the gate opens, so the retry polls (bounded).
  let res;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      res = await pipeline.create(body);
      break;
    } catch (e) {
      if (e.error?.code !== "E_IN_PROGRESS") throw e;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  assert.ok(res !== undefined, "the retry returned the launch outcome within the bound");
  assert.equal((await sessionRow(res.session_id)).state, "running");
  assert.equal(host.spawns.length, 1);
});

test("no PTY host before the commit: E_HOST_LOST, nothing sent, and the retry finishes the same launch", async () => {
  const f = await fixture();
  const host = fakeHost();
  host.reachable = false;
  const { pipeline } = makePipeline(store, { host });
  const body = createBody(f.seeded);
  assert.equal(await kspCode(pipeline.create(body)), "E_HOST_LOST");
  const [spawnOp] = await store.all("SELECT phase FROM operations WHERE kind = 'session.spawn' AND parent_id IN (SELECT id FROM operations WHERE command_id = ?)", body.command_id);
  assert.equal(spawnOp.phase, "intended");
  host.reachable = true;
  const res = await pipeline.create(body);
  assert.equal((await sessionRow(res.session_id)).state, "running");
  assert.equal(host.spawns.length, 1);
  assert.equal((await store.all("SELECT count(*) AS n FROM agents WHERE task_id = ?", f.seeded.task_id))[0].n, 1);
});

test("M9-C18: the launch choice is exact (10 of 10 per vector), and refused calls create 0 worktrees", async () => {
  const host = fakeHost();
  const { pipeline } = makePipeline(store, { host });
  const two = await fixture({ second: true });
  const one = await fixture();
  const first = await pipeline.create(createBody(one.seeded));
  const counts = () => [worktrees(one.repo), worktrees(two.repo)];
  const start = counts();
  for (let i = 0; i < 10; i += 1) {
    assert.equal(await kspCode(pipeline.create(createBody(two.seeded))), "E_INVALID_ARGUMENT", "two repositories, none named");
    assert.equal(await kspCode(pipeline.create(createBody(one.seeded, { base: "refs/heads/no-such-branch" }))), "E_INVALID_ARGUMENT", "unresolvable base");
    assert.equal(await kspCode(pipeline.create(createBody(one.seeded, { agent_id: first.agent_id }))), "E_SPAWN_CONFLICT", "relaunch while live");
    assert.equal(await kspCode(pipeline.create(createBody(one.seeded, { agent_id: first.agent_id, repository_id: two.seeded.repository_id }))), "E_INVALID_ARGUMENT", "relaunch naming another repository");
  }
  assert.deepEqual(counts(), start);
  // The live session ends; a relaunch reuses the ready workspace (10 of 10) and creates no worktree.
  let latest = first;
  for (let i = 0; i < 10; i += 1) {
    await store.apply("session.trigger", { session_id: latest.session_id, runtime_epoch: latest.runtime_epoch, trigger: { kind: "exit", reason: "exited" } });
    latest = await pipeline.create(createBody(one.seeded, { agent_id: first.agent_id }));
    assert.equal(latest.agent_id, first.agent_id);
    assert.equal(latest.created, false);
    assert.equal(host.spawns.at(-1).cwd, planned(one, first.agent_id).path);
  }
  assert.deepEqual(counts(), start);
  // A failed workspace is E_WORKSPACE_UNAVAILABLE with remediation.
  await store.apply("session.trigger", { session_id: latest.session_id, runtime_epoch: latest.runtime_epoch, trigger: { kind: "exit", reason: "exited" } });
  const [assigned] = await store.all("SELECT workspace_id FROM workspace_assignments WHERE agent_id = ?", first.agent_id);
  await store.sql("UPDATE workspaces SET state = 'failed' WHERE id = ?", assigned.workspace_id);
  for (let i = 0; i < 10; i += 1) {
    let failure;
    await pipeline.create(createBody(one.seeded, { agent_id: first.agent_id })).catch((e) => (failure = e.error));
    assert.equal(failure.code, "E_WORKSPACE_UNAVAILABLE");
    assert.ok(failure.details.remediation.length > 0);
  }
  assert.deepEqual(counts(), start);
});

test("M9-C18: a project with no repository is E_INVALID_ARGUMENT", async () => {
  const project = await store.run("project.create", { name: "No repository" });
  const task = await store.run("task.create", { project_id: project.project_id, title: "t" });
  const { pipeline } = makePipeline(store, { host: fakeHost(), git: testGit() });
  for (let i = 0; i < 10; i += 1) {
    assert.equal(await kspCode(pipeline.create(createBody({ task_id: task.task_id }))), "E_INVALID_ARGUMENT");
  }
});
