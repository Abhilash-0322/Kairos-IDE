// `kairos workspace ...` argument handling (KAI-088 lane C). Usage errors exit 2 before any
// connection or journal write; the end-to-end path runs in scripts/qa/remote-e2e.mjs.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT, run, USAGE } from "@kairos/cli";
import { workspaceLines } from "../dist/workspace.js";

async function command(args) {
  let out = "", err = "";
  const code = await run(args, { io: { out: (s) => { out += s; }, err: (s) => { err += s; } } });
  return { code, out, err };
}

test("usage lists every workspace command and the opt-in setter", () => {
  for (const verb of ["inspect", "fetch", "push", "pr", "pr-view", "remote-delete"]) assert.match(USAGE, new RegExp(`kairos workspace ${verb} --agent <id>`));
  assert.match(USAGE, /kairos project configure-repository <repository_id> --remote-branch-delete on\|off/);
});

test("usage errors exit 2 and write no journal", async (t) => {
  const support = mkdtempSync(join(tmpdir(), "kc-ws-"));
  t.after(() => rmSync(support, { recursive: true, force: true }));
  for (const args of [
    ["workspace", "push"],
    ["workspace", "push", "--agent", "a", "extra"],
    ["workspace", "pr", "--agent", "a", "--force"],
    ["workspace", "merge", "--agent", "a"],
    ["workspace"],
    ["project", "configure-repository", "r", "--remote-branch-delete", "yes"],
    ["project", "configure-repository", "--remote-branch-delete", "on"],
  ]) {
    const r = await command([...args, "--support", support]);
    assert.equal(r.code, EXIT.usage, `${args.join(" ")}: ${r.err}`);
  }
  assert.equal(existsSync(join(support, "cli", "commands")), false, "nothing was journaled");
});

test("workspaceLines renders each remote result", () => {
  assert.deepEqual(workspaceLines("workspace.push", { branch: "kairos/x", remote: "origin", status: "new", oid: "a".repeat(40), upstream: "refs/remotes/origin/kairos/x" })[2], "status      new");
  assert.equal(workspaceLines("workspace.pr_create", { created: true, pr: { number: 3, url: "u", state: "OPEN" } })[0], "pr          #3 u");
  assert.equal(workspaceLines("repository.configure", { repository_id: "r", remote_branch_delete: false })[1], "remote branch delete  off");
  assert.match(workspaceLines("workspace.fetch", { remote: "origin", counts: { created: 0, updated: 1, pruned: 2 }, updated: [{ ref: "refs/remotes/origin/main", from: "1".repeat(40), to: "2".repeat(40) }] })[1], /0 created, 1 updated, 2 pruned/);
});
