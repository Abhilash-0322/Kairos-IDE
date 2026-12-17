// Section 4.3 typed operations against scratch repositories: preflights refuse before Git runs,
// the ignore entry is added at most once, bare and non-repositories are refused, and a branch
// checked out in a worktree is never deleted.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { RepoMutex, ensureExcluded } from "@kairos/git";
import { GIT_PATH, git, makeRepo, refs, scratch, testGit } from "./helpers.mjs";

test("repoInfo reports Git's absolute paths and refuses bare and non-repositories", async (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const repo = makeRepo(s.dir);
  const g = testGit();
  const info = await g.repoInfo(repo.primary);
  assert.deepEqual(info, { toplevel: repo.primary, commonDir: repo.commonDir, gitDir: repo.commonDir, head: repo.head });
  const bare = join(s.dir, "bare.git");
  execFileSync(GIT_PATH, ["init", "-q", "--bare", bare]);
  await assert.rejects(g.repoInfo(bare), { code: "E_REPO_UNSUPPORTED" });
  const plain = join(s.dir, "plain");
  mkdirSync(plain);
  await assert.rejects(g.repoInfo(plain), { code: "E_REPO_UNSUPPORTED" });
  await assert.rejects(g.repoInfo("relative/path"), { code: "E_INVALID_ARGUMENT" });
  await assert.rejects(g.repoInfo("-oops"), { code: "E_INVALID_ARGUMENT" });
});

test("worktreeAdd refuses an occupied path and an existing branch before Git runs, and never clobbers", async (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const repo = makeRepo(s.dir);
  const runs = [];
  const g = testGit({ onRun: (args) => runs.push(args.join(" ")) });
  const path = join(repo.primary, ".worktrees", "kai-1", "agents", "a");
  await g.worktreeAdd(repo, path, "kairos/kai-1-a", repo.head);
  assert.equal(git(path, "rev-parse", "--abbrev-ref", "HEAD"), "kairos/kai-1-a");
  const before = refs(repo.primary);

  runs.length = 0;
  await assert.rejects(g.worktreeAdd(repo, path, "kairos/kai-1-b", repo.head), { code: "E_PATH_OCCUPIED" });
  await assert.rejects(g.worktreeAdd(repo, join(s.dir, "elsewhere"), "kairos/kai-1-a", repo.head), { code: "E_BRANCH_EXISTS" });
  assert.equal(runs.filter((r) => r.startsWith("worktree add")).length, 0, "refused calls never reach worktree add");
  assert.equal(refs(repo.primary), before);
  await assert.rejects(g.worktreeAdd(repo, join(s.dir, "x"), "-bad", repo.head), { code: "E_INVALID_ARGUMENT" });
  await assert.rejects(g.worktreeAdd(repo, join(s.dir, "x"), "bad..name", repo.head), { code: "E_INVALID_ARGUMENT" });
  await assert.rejects(g.worktreeAdd(repo, join(s.dir, "x"), "kairos/ok", "HEAD"), { code: "E_INVALID_ARGUMENT" });
});

test("ensureExcluded adds /.worktrees/ once, and not at all when already ignored", async (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const g = testGit();
  const repo = makeRepo(s.dir);
  assert.equal(await ensureExcluded(g, repo), true);
  assert.equal(await ensureExcluded(g, repo), false);
  const lines = readFileSync(join(repo.commonDir, "info", "exclude"), "utf8").split("\n").filter((l) => l === "/.worktrees/");
  assert.equal(lines.length, 1);

  const other = makeRepo(s.dir, "ignored");
  writeFileSync(join(other.primary, ".gitignore"), ".worktrees/\n");
  const excludeBefore = readFileSync(join(other.commonDir, "info", "exclude"), "utf8");
  assert.equal(await ensureExcluded(g, other), false);
  assert.equal(readFileSync(join(other.commonDir, "info", "exclude"), "utf8"), excludeBefore);
});

test("deleteBranch refuses a branch a worktree has checked out, and is compare-and-swap otherwise", async (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const repo = makeRepo(s.dir);
  const g = testGit();
  const path = join(s.dir, "wt");
  await g.worktreeAdd(repo, path, "kairos/x", repo.head);
  await assert.rejects(g.deleteBranch(repo, "kairos/x", repo.head), { code: "E_INVALID_ARGUMENT" });
  git(repo.primary, "branch", "kairos/y", repo.head);
  await assert.rejects(g.deleteBranch(repo, "kairos/y", "1".repeat(40)), { code: "E_GIT_FAILED" });
  assert.equal(await g.refOid(repo.primary, "refs/heads/kairos/y"), repo.head);
  await g.deleteBranch(repo, "kairos/y", repo.head);
  assert.equal(await g.refOid(repo.primary, "refs/heads/kairos/y"), null);
});

test("reads: refOid, isMerged, aheadBehind", async (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const repo = makeRepo(s.dir);
  const g = testGit();
  assert.equal(await g.refOid(repo.primary, "refs/heads/main"), repo.head);
  assert.equal(await g.refOid(repo.primary, "refs/heads/absent"), null);
  git(repo.primary, "commit", "-q", "--allow-empty", "-m", "two");
  assert.equal(await g.isMerged(repo.primary, repo.head, "refs/heads/main"), true);
  assert.deepEqual(await g.aheadBehind(repo.primary, repo.head, "refs/heads/main"), { ahead: 0, behind: 1 });
});

test("RepoMutex runs one mutation per repository at a time, and other repositories in parallel", async () => {
  const mutex = new RepoMutex();
  const order = [];
  let active = 0;
  let peak = 0;
  const job = (key, name, ms) =>
    mutex.run(key, async () => {
      active += 1;
      peak = Math.max(peak, active);
      order.push(`start ${name}`);
      await new Promise((r) => setTimeout(r, ms));
      order.push(`end ${name}`);
      active -= 1;
    });
  await Promise.all([job("/a", "a1", 30), job("/a", "a2", 5), job("/a", "a3", 5)]);
  assert.deepEqual(order, ["start a1", "end a1", "start a2", "end a2", "start a3", "end a3"]);
  assert.equal(peak, 1);
  peak = 0;
  await Promise.all([job("/a", "x", 20), job("/b", "y", 20)]);
  assert.equal(peak, 2);
});
