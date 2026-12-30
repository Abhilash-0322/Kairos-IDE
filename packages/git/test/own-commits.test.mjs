// KAI-328: which commits in a worktree's history are its agent's own, on real Git repositories.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { namesTask, ownCommits } from "../dist/index.js";
import { git, makeRepo, scratch, testGit } from "./helpers.mjs";

function fixture(t) {
  const s = scratch("kairos-own-");
  t.after(s.cleanup);
  const { primary } = makeRepo(s.dir);
  const base = git(primary, "rev-parse", "main");
  const work = join(s.dir, "work");
  git(primary, "worktree", "add", "-q", "-b", "agent", work, base);
  const commit = (cwd, file, message = file, text = `${file}\n`) => {
    writeFileSync(join(cwd, file), text);
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", message);
    return git(cwd, "rev-parse", "HEAD");
  };
  const own = async (o = {}) => (await ownCommits(testGit(), { cwd: work, base, tip: git(work, "rev-parse", "HEAD"), targets: ["refs/heads/main"], taskKey: "KAI-32", live: true, recorded: null, ...o })).map((c) => [c.files.join(), c.merged]);
  return { primary, work, base, commit, own };
}

test("a live worktree: its own commits, before and after they merge, never main's", async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.own(), []);
  f.commit(f.work, "a.txt");
  f.commit(f.primary, "theirs.txt");
  git(f.work, "merge", "-q", "--no-edit", "main");
  f.commit(f.work, "b.txt");
  assert.deepEqual(await f.own(), [["a.txt", false], ["b.txt", false]]);
  git(f.primary, "merge", "-q", "--ff-only", "agent");
  assert.deepEqual(await f.own(), [["a.txt", true], ["b.txt", true]], "the reflog still tells them from main's");
  f.commit(f.primary, "later.txt");
  git(f.work, "merge", "-q", "--ff-only", "main");
  assert.deepEqual(await f.own(), [["a.txt", true], ["b.txt", true]], "a fast-forward makes no commit");
});

test("a rebase and an amend keep the commits; a merged lane counts by its task key", async (t) => {
  const f = fixture(t);
  f.commit(f.work, "a.txt");
  git(f.work, "commit", "-q", "--amend", "-m", "amended");
  f.commit(f.primary, "theirs.txt");
  f.commit(f.primary, "lane.txt", "feat: lane (KAI-32)");
  f.commit(f.primary, "near.txt", "feat: near miss (KAI-328)");
  git(f.work, "rebase", "-q", "main");
  git(f.primary, "merge", "-q", "--ff-only", "agent");
  assert.deepEqual(await f.own(), [["lane.txt", true], ["a.txt", true]]);
});

test("a removed worktree: exactly what was recorded, else the task key, else commits naming no other task", async (t) => {
  const f = fixture(t);
  const a = f.commit(f.work, "a.txt");
  const removed = { cwd: f.primary, live: false };
  f.commit(f.work, "b.txt", "fix: b (KAI-32)");
  f.commit(f.work, "UTF.txt", "read UTF-8");
  f.commit(f.work, "c.txt", "fix: c (ECX-7)");
  git(f.primary, "merge", "-q", "--ff-only", "agent");
  assert.deepEqual(await f.own({ ...removed, recorded: [a] }), [["a.txt", true]]);
  assert.deepEqual(await f.own({ ...removed, recorded: [] }), []);
  assert.deepEqual(await f.own(removed), [["b.txt", true]]);
  assert.deepEqual(await f.own({ ...removed, taskKey: "KAI-9" }), [["a.txt", true], ["UTF.txt", true]]);
});

test("a history merged in from another root is nobody's change here", async (t) => {
  const f = fixture(t);
  const tree = git(f.primary, "rev-parse", "main^{tree}");
  const root = git(f.primary, "commit-tree", tree, "-m", "first public release");
  git(f.work, "merge", "-q", "--allow-unrelated-histories", "--no-edit", root);
  f.commit(f.work, "a.txt");
  assert.deepEqual(await f.own(), [["a.txt", false]]);
});

test("a rename lists both paths, and odd file names survive", async (t) => {
  const f = fixture(t);
  f.commit(f.work, "old name é.txt", "add", "same content\nline\n");
  git(f.work, "mv", "old name é.txt", "new.txt");
  git(f.work, "commit", "-q", "-m", "move");
  assert.deepEqual((await f.own()).map(([files]) => files.split(",").sort()), [["old name é.txt"], ["new.txt", "old name é.txt"].sort()]);
});

test("namesTask matches whole keys only", () => {
  assert.ok(namesTask("fix (KAI-32)", "KAI-32"));
  assert.ok(namesTask("kai-32: fix", "KAI-32"));
  assert.ok(!namesTask("fix (KAI-328)", "KAI-32"));
  assert.ok(!namesTask("XKAI-32", "KAI-32"));
});
