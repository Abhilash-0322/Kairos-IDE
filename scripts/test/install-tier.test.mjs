import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { classifyRange, guard, pending, tierOfPath } from "../install-tier.mjs";

function repo(t) {
  const dir = mkdtempSync(join(tmpdir(), "install-tier-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
  git("init", "-q", "-b", "main");
  const commit = (path, message, trailer = null) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), `${Math.random()}\n`);
    git("add", "-A");
    git("commit", "-q", "-m", message, ...(trailer === null ? [] : ["--trailer", trailer]));
    return git("rev-parse", "HEAD");
  };
  return { dir, git, commit };
}

test("paths classify by what installing them stops", () => {
  assert.equal(tierOfPath("migrations/kairos/0026-x.sql"), "drain");
  assert.equal(tierOfPath("services/kairos-pty/rust/src/host.rs"), "drain");
  assert.equal(tierOfPath("Cargo.lock"), "drain");
  assert.equal(tierOfPath("services/kairos-pty/test/host.test.mjs"), "none");
  assert.equal(tierOfPath("services/kairosd/src/daemon.ts"), "coordinator");
  assert.equal(tierOfPath("services/kairosd/test/daemon.test.mjs"), "none");
  assert.equal(tierOfPath("apps/desktop/src/renderer/App.tsx"), "frontend");
  assert.equal(tierOfPath("docs/modules/m2-pty-host.md"), "none");
});

test("a range reports drain with the commits that force it; a docs range needs no install", (t) => {
  const r = repo(t);
  const base = r.commit("README.md", "init");
  r.commit("services/kairosd/src/a.ts", "feat: kairosd (KAI-1)");
  const mig = r.commit("migrations/kairos/0001.sql", "feat: migration (KAI-2)", "Install-Tier: drain");
  const docs = r.commit("docs/x.md", "docs only");
  const range = classifyRange(r.dir, base, mig);
  assert.equal(range.tier, "drain");
  assert.deepEqual(range.commits.map((c) => [c.sha, c.tasks]), [[mig, ["KAI-2"]]]);
  assert.equal(classifyRange(r.dir, mig, docs).tier, "none");
});

test("the guard requires Install-Tier: drain on drain commits and refuses a trailer below the files", (t) => {
  const r = repo(t);
  r.commit("README.md", "init");
  r.git("branch", "base");
  r.commit("migrations/kairos/0001.sql", "migration without trailer");
  assert.match(guard(r.dir, "base").problems.join("\n"), /Install-Tier: drain/);
  r.git("commit", "-q", "--amend", "--no-edit", "--trailer", "Install-Tier: drain");
  assert.deepEqual(guard(r.dir, "base").problems, []);
  r.commit("services/kairosd/src/a.ts", "claims frontend", "Install-Tier: frontend");
  assert.match(guard(r.dir, "base").problems.join("\n"), /declares Install-Tier: frontend but its files need coordinator/);
  r.git("reset", "-q", "--hard", "HEAD~1");
  r.commit("docs/x.md", "raised by hand", "Install-Tier: drain");
  assert.deepEqual(guard(r.dir, "base").problems, []);
  assert.equal(classifyRange(r.dir, "base", "HEAD").commits.length, 2, "a trailer raises a docs commit into the drain batch");
  r.commit("docs/y.md", "typo", "Install-Tier: drian");
  assert.match(guard(r.dir, "base").problems.join("\n"), /"drian" is not one of/);
});

test("pending measures from the newest installed install-cli receipt, ignoring failed ones", (t) => {
  const r = repo(t);
  const old = r.commit("README.md", "init");
  const drained = r.commit("services/kairos-pty/rust/src/a.rs", "host", "Install-Tier: drain");
  const support = mkdtempSync(join(tmpdir(), "install-tier-support-"));
  t.after(() => rmSync(support, { recursive: true, force: true }));
  writeFileSync(join(support, `cli-install-${old}-1000.json`), JSON.stringify({ status: "installed" }));
  writeFileSync(join(support, `cli-install-${drained}-3000.json`), JSON.stringify({ status: "activation-failed" }));
  let result = pending({ repo: r.dir, support, target: "HEAD", coordinator: null });
  assert.equal(result.last_drain.commit, old);
  assert.equal(result.drain_owed, true);
  writeFileSync(join(support, `cli-install-${drained}-2000.json`), JSON.stringify({ status: "installed" }));
  r.commit("apps/desktop/src/x.tsx", "ui");
  result = pending({ repo: r.dir, support, target: "HEAD", coordinator: null });
  assert.equal(result.last_drain.commit, drained);
  assert.equal(result.drain_owed, false);
  assert.equal(result.drain.tier, "frontend");
});

test("KAI-249: after a history rewrite the new root counts only for what it changed; a later drain still reports", (t) => {
  const r = repo(t);
  r.commit("services/kairos-pty/rust/src/a.rs", "host", "Install-Tier: drain");
  r.commit("services/kairosd/src/a.ts", "kairosd");
  const drained = r.commit("migrations/kairos/0001.sql", "migration", "Install-Tier: drain");
  r.git("checkout", "-q", "--orphan", "release");
  const root = r.commit("docs/x.md", "first public release");
  assert.equal(r.git("rev-list", "--count", root), "1");
  let range = classifyRange(r.dir, drained, root);
  assert.deepEqual([range.tier, range.commits], ["none", []], "unchanged host and migrations owe nothing");
  r.commit("services/kairosd/src/a.ts", "feat: kairosd");
  assert.equal(classifyRange(r.dir, drained, "HEAD").tier, "coordinator");
  const mig = r.commit("migrations/kairos/0002.sql", "feat: migration (KAI-2)", "Install-Tier: drain");
  range = classifyRange(r.dir, drained, "HEAD");
  assert.deepEqual([range.tier, range.commits.map((c) => c.sha)], ["drain", [mig]]);
  // Once a drain installed the new history, its root is an ancestor and plays no part.
  assert.equal(classifyRange(r.dir, mig, "HEAD").tier, "none");
});

test("KAI-249: a rewrite that itself changes the host still owes a drain, and names the root", (t) => {
  const r = repo(t);
  const drained = r.commit("services/kairos-pty/rust/src/a.rs", "host", "Install-Tier: drain");
  r.git("checkout", "-q", "--orphan", "release");
  const root = r.commit("services/kairos-pty/rust/src/a.rs", "release with a changed host");
  const range = classifyRange(r.dir, drained, root);
  assert.deepEqual([range.tier, range.commits.map((c) => [c.sha, c.reasons])], ["drain", [[root, ["services/kairos-pty/rust/src/a.rs"]]]]);
});
