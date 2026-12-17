// M9-C9 (correctness half): inspect matches `git status` and `rev-list` ground truth across the
// fixture states, and changes nothing. M9-C11's inspect half: an externally deleted worktree
// reads `missing` and is never recreated. Latency is measured only in the quiet window.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { inspectWorkspace, writeMarker } from "@kairos/git";
import { git, makeRepo, refs, scratch, testGit, treeHash, uuid } from "./helpers.mjs";

const INSTALL = "install-a";

async function provision(g, repo, name) {
  const id = uuid();
  const path = join(repo.primary, ".worktrees", "kai-1", "agents", name);
  const branch = `kairos/kai-1-${name}`;
  await g.worktreeAdd(repo, path, branch, repo.head);
  writeMarker((await g.gitDirs(path)).gitDir, { schema: 1, workspace_id: id, install_id: INSTALL, agent_id: name, task_id: "t" });
  return { workspace_id: id, repository_id: "r", task_id: "t", agent_id: name, kind: "linked", state: "ready", immutable_path: path, trash_path: null, branch, base_oid: repo.head };
}

/** Ground truth straight from Git, independent of the parser under test. */
function truth(path, primary, base) {
  // Untrimmed: a v1 line may begin with a space (" M file").
  const lines = execFileSync("git", ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: path, encoding: "utf8" }).split("\n").filter(Boolean);
  const head = git(path, "rev-parse", "HEAD");
  const [ahead] = git(primary, "rev-list", "--left-right", "--count", `${head}...refs/heads/main`).split(/\s+/).map(Number);
  const [, behind] = git(primary, "rev-list", "--left-right", "--count", `${base}...refs/heads/main`).split(/\s+/).map(Number);
  let merged = true;
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", head, "refs/heads/main"], { cwd: primary });
  } catch {
    merged = false;
  }
  return {
    head_oid: head,
    staged: lines.filter((l) => !l.startsWith("??") && !l.startsWith("UU") && !l.startsWith("AA") && l[0] !== " ").length,
    unstaged: lines.filter((l) => !l.startsWith("??") && !l.startsWith("UU") && !l.startsWith("AA") && l[1] !== " ").length,
    untracked: lines.filter((l) => l.startsWith("??")).length,
    conflicted: lines.filter((l) => l.startsWith("UU") || l.startsWith("AA")).length,
    ahead,
    behind,
    merged,
  };
}

test("M9-C9: inspect matches Git ground truth across the fixture states and changes nothing", async (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const g = testGit();
  const repo = makeRepo(s.dir);
  const repoFacts = { primary_path: repo.primary, common_dir: repo.commonDir, integration_ref: "refs/heads/main" };

  // Each state is built on its own workspace so they are independent.
  const states = {
    clean: () => {},
    staged: (p) => { writeFileSync(join(p, "README.md"), "s\n"); git(p, "add", "README.md"); },
    unstaged: (p) => writeFileSync(join(p, "README.md"), "u\n"),
    untracked: (p) => writeFileSync(join(p, "new.txt"), "n\n"),
    staged_and_unstaged: (p) => { writeFileSync(join(p, "README.md"), "s\n"); git(p, "add", "README.md"); writeFileSync(join(p, "README.md"), "u\n"); },
    ahead: (p) => git(p, "commit", "-q", "--allow-empty", "-m", "ahead"),
    ahead_two: (p) => { git(p, "commit", "-q", "--allow-empty", "-m", "a1"); git(p, "commit", "-q", "--allow-empty", "-m", "a2"); },
    many_untracked: (p) => { for (let i = 0; i < 5; i += 1) writeFileSync(join(p, `u${i}`), "x"); },
    deleted_tracked: (p) => rmSync(join(p, "README.md")),
    conflicted: (p) => {
      git(p, "checkout", "-q", "-b", `side-${Date.now()}`);
      writeFileSync(join(p, "README.md"), "side\n");
      git(p, "commit", "-qam", "side");
      const side = git(p, "rev-parse", "HEAD");
      git(p, "checkout", "-q", "-");
      writeFileSync(join(p, "README.md"), "mine\n");
      git(p, "commit", "-qam", "mine");
      try { git(p, "merge", "-q", side); } catch { /* conflict intended */ }
    },
  };
  const workspaces = {};
  for (const [name, setup] of Object.entries(states)) {
    workspaces[name] = await provision(g, repo, name.replace(/_/g, "-"));
    setup(workspaces[name].immutable_path);
  }
  // "behind" and "merged" depend on main moving after provisioning.
  git(repo.primary, "commit", "-q", "--allow-empty", "-m", "main moves");
  const mergedWs = await provision(g, repo, "merged");
  workspaces.merged = mergedWs;
  const behindWs = workspaces.clean;

  // Detached: the agent detached its worktree; the recorded branch no longer matches (O4).
  const detached = await provision(g, repo, "detached");
  git(detached.immutable_path, "checkout", "-q", "--detach");
  // Missing (M9-C11's inspect half): deleted externally.
  const missing = await provision(g, repo, "missing");
  rmSync(missing.immutable_path, { recursive: true, force: true });

  // Every fixture exists now; from here on only inspect runs.
  const snapshotBefore = { tree: treeHash(repo.primary), refs: refs(repo.primary) };
  let matched = 0;
  for (const [name, ws] of Object.entries(workspaces)) {
    const view = await inspectWorkspace(g, ws, repoFacts, INSTALL, null);
    const want = truth(ws.immutable_path, repo.primary, ws.base_oid);
    assert.equal(view.state, "ready", name);
    assert.deepEqual(view.ownership, { ok: true }, name);
    assert.deepEqual(
      { head_oid: view.head_oid, ...view.dirty, ahead: view.ahead, behind: view.behind, merged: view.merged },
      want,
      name,
    );
    matched += 1;
  }
  assert.equal((await inspectWorkspace(g, behindWs, repoFacts, INSTALL, null)).behind, 1, "behind counts commits main gained since base_oid");
  assert.equal((await inspectWorkspace(g, mergedWs, repoFacts, INSTALL, null)).merged, true);

  const dview = await inspectWorkspace(g, detached, repoFacts, INSTALL, null);
  assert.deepEqual(dview.ownership, { ok: false, failed: ["O4"] });
  assert.equal(dview.state, "ready", "O4 alone does not make a workspace missing");
  matched += 1;

  // Missing is reported missing and never recreated.
  const mview = await inspectWorkspace(g, missing, repoFacts, INSTALL, null);
  assert.equal(mview.state, "missing");
  assert.ok(mview.ownership.ok === false && mview.ownership.failed.includes("O1"));
  assert.equal(mview.dirty, null);
  assert.equal(existsSync(missing.immutable_path), false, "inspect never recreates the path");
  matched += 1;

  // Primary checkout row: inspected, never ownership-checked as linked.
  const pview = await inspectWorkspace(g, { workspace_id: uuid(), repository_id: "r", task_id: null, agent_id: null, kind: "primary", state: "ready", immutable_path: repo.primary, trash_path: null, branch: null, base_oid: null }, repoFacts, INSTALL, null);
  assert.equal(pview.kind, "primary");
  assert.equal(pview.head_oid, git(repo.primary, "rev-parse", "HEAD"));
  matched += 1;

  assert.ok(matched >= 14, `fixture states checked: ${matched}`);
  assert.deepEqual({ tree: treeHash(repo.primary), refs: refs(repo.primary) }, snapshotBefore, "inspect changed nothing");
});

test("inspect refuses with E_GIT_UNSUPPORTED on a missing Git", async () => {
  const { Git } = await import("@kairos/git");
  const g = new Git({ gitPath: "/no/such/git", env: {} });
  await assert.rejects(inspectWorkspace(g, { workspace_id: "w", repository_id: "r", task_id: null, agent_id: null, kind: "linked", state: "ready", immutable_path: "/x", trash_path: null, branch: "b", base_oid: null }, { primary_path: "/p", common_dir: "/p/.git", integration_ref: "refs/heads/main" }, INSTALL, null), { code: "E_GIT_UNSUPPORTED" });
});
