// M9-C4: ownership checks refuse. One fixture per check O1 to O6; each returns E_OWNERSHIP with
// the working tree, refs, and admin directory unchanged.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { checkOwnership, requireOwnership, writeMarker } from "@kairos/git";
import { makeRepo, refs, scratch, testGit, treeHash, uuid } from "./helpers.mjs";

function adminSnapshot(commonDir) {
  const out = [];
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = `${rel}/${name.name}`;
      if (name.isDirectory()) walk(join(dir, name.name), r);
      else out.push(`${r}:${readFileSync(join(dir, name.name)).toString("base64")}`);
    }
  };
  walk(join(commonDir, "worktrees"), "");
  return out.join("\n");
}

test("M9-C4: each of O1 to O6 refuses with E_OWNERSHIP and changes nothing", async (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const g = testGit();
  const repo = makeRepo(s.dir);
  const installId = "install-a";
  const workspaceId = uuid();
  const path = join(repo.primary, ".worktrees", "kai-1", "agents", "a");
  await g.worktreeAdd(repo, path, "kairos/kai-1-a", repo.head);
  const dirs = await g.gitDirs(path);
  writeMarker(dirs.gitDir, { schema: 1, workspace_id: workspaceId, install_id: installId, agent_id: "a", task_id: "t" });

  const repoFacts = { primary_path: repo.primary, common_dir: repo.commonDir };
  const good = { workspace_id: workspaceId, kind: "linked", state: "ready", immutable_path: path, trash_path: null, branch: "kairos/kai-1-a" };
  assert.deepEqual(await checkOwnership(g, good, repoFacts, installId, ["ready"]), [], "the owned workspace passes every check");

  const alias = join(s.dir, "alias");
  symlinkSync(repo.primary, alias);
  const unregistered = join(s.dir, "unregistered");
  mkdirSync(unregistered);

  const fixtures = [
    ["O1", { ...good, immutable_path: join(alias, ".worktrees", "kai-1", "agents", "a") }, installId],
    ["O2", { ...good, state: "failed" }, installId],
    ["O3", { ...good, immutable_path: unregistered }, installId],
    ["O4", { ...good, branch: "kairos/kai-1-other" }, installId],
    ["O5", good, "install-b"],
    ["O6", { ...good, immutable_path: repo.primary, branch: "main" }, installId],
  ];
  const before = { tree: treeHash(repo.primary), wt: treeHash(path), refs: refs(repo.primary), admin: adminSnapshot(repo.commonDir) };
  let refused = 0;
  for (const [check, facts, install] of fixtures) {
    await assert.rejects(requireOwnership(g, facts, repoFacts, install, ["ready"]), (error) => {
      assert.equal(error.code, "E_OWNERSHIP");
      assert.ok(error.details.failed.includes(check), `${check} in ${error.details.failed.join(",")}`);
      return true;
    });
    refused += 1;
  }
  assert.equal(refused, 6);
  assert.deepEqual({ tree: treeHash(repo.primary), wt: treeHash(path), refs: refs(repo.primary), admin: adminSnapshot(repo.commonDir) }, before);
});
