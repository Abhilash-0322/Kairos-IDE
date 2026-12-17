// ECX-030: `kairos agent approvals` and `kairos agent approve --all` against a real PTY host, with
// twelve stand-in agents drawing captured dialogs while a desktop pane holds each one's writer lease
// (what silently dropped the first key an orchestrator typed by hand). Runs with KAIROS_PTY_BIN.
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXIT, run } from "@kairos/cli";
import { client, socketPath, startReady, tempSupport } from "../../../services/kairosd/test/helpers.mjs";
import { seedIdentityStore } from "../../../services/kairosd/test/identity-store.mjs";

const hostBin = process.env.KAIROS_PTY_BIN;
const SCREENS = fileURLToPath(new URL("../../../packages/domain/test/fixtures/approval-screens.json", import.meta.url));
const TUI = fileURLToPath(new URL("./fixtures/approval-tui.mjs", import.meta.url));
const MODEL = fileURLToPath(new URL("../../../services/kairos-term/main.mjs", import.meta.url));
const COUNT = 12;

/** kairosd spawns a host with --model none; the installed service runs one with the terminal model, which screens come from. */
function hostWithModel(support) {
  const path = join(support, "..", "kairos-pty");
  const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
  // exec, so the process kairosd spawned (and the test's cleanup stops) is the host itself.
  writeFileSync(path, `#!/bin/sh
for arg; do shift; [ "$arg" = none ] && arg=process; set -- "$@" "$arg"; done
exec ${quote(hostBin)} "$@" --model-entry ${quote(MODEL)} --node-path ${quote(process.execPath)}
`);
  chmodSync(path, 0o755);
  return path;
}

test("one command approves every open prompt, typed over the panes that hold the terminals, and holds the destructive one", { timeout: 120_000, skip: hostBin ? false : "needs a PTY host binary in KAIROS_PTY_BIN" }, async (t) => {
  const support = tempSupport(t);
  const seed = await seedIdentityStore(support, { tasks: COUNT });
  await startReady(t, support, [], { hostBin: hostWithModel(support) });
  const desktop = await client.connect(socketPath(support));
  t.after(() => desktop.close());
  assert.equal((await desktop.request("hello", client.helloBody(client.readToken(support), { role: "desktop", capabilities: ["terminal.stream", "event.push"] }))).ok, true);
  const kairos = async (...args) => {
    let out = "";
    let err = "";
    const started = performance.now();
    const code = await run([...args, "--support", support], { io: { out: (s) => (out += s), err: (s) => (err += s) }, env: { PATH: process.env.PATH, HOME: support }, sleep: () => Promise.resolve() });
    return { code, out, err, ms: Math.round(performance.now() - started) };
  };
  const logs = [];
  for (const [i, agent] of seed.agents.entries()) {
    const screen = agent.provider === "codex" ? "codex_worker" : i === COUNT - 1 ? "claude_danger" : "claude_100";
    logs.push(join(support, `keys-${i}.log`));
    let created;
    for (let n = 0; n < 100; n += 1) {
      created = await desktop.request("session.create", { command_id: `approve-${i}`, argv: [process.execPath, TUI, SCREENS, screen, "1", logs[i]], cwd: "/tmp", env: { PATH: "/usr/bin:/bin", TERM: "xterm-256color" }, cols: 120, rows: 40, task_id: agent.task_id, agent_id: agent.agent_id, resume_argv: null });
      if (created.ok || created.error.code !== "E_HOST_LOST") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(created.ok, true, JSON.stringify(created.error));
    const held = await desktop.request("lease.acquire", { session_id: created.body.session_id, runtime_epoch: created.body.runtime_epoch, view_id: `pane-${i}`, takeover: false });
    assert.equal(held.ok, true, JSON.stringify(held.error));
  }
  let listed;
  for (let n = 0; n < 30; n += 1) {
    listed = await kairos("agent", "approvals", "--json");
    if (listed.code === EXIT.ok && JSON.parse(listed.out).prompts.length === COUNT) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  listed = await kairos("agent", "approvals", "--json");
  const body = JSON.parse(listed.out);
  assert.equal(body.prompts.length, COUNT, listed.out + listed.err);
  assert.deepEqual(body.unreadable, []);

  const one = await kairos("agent", "approve", "--task", seed.tasks[0].key.toLowerCase());
  assert.equal(one.code, EXIT.ok, one.out + one.err);
  assert.match(one.out, /approved 1 of 1 open permission prompt/);

  const all = await kairos("agent", "approve", "--all");
  assert.equal(all.code, EXIT.ok, all.out + all.err);
  assert.match(all.out, new RegExp(`approved ${COUNT - 2} of ${COUNT - 1} open permission prompts, held 1`));
  for (const [i, log] of logs.entries()) {
    if (i === COUNT - 1) assert.equal(existsSync(log), false, "nothing was typed into the held prompt");
    else assert.equal(readFileSync(log, "utf8"), '"1"\n', `agent ${i} got exactly one key`);
  }
  const risky = await kairos("agent", "approve", seed.agents[COUNT - 1].agent_id, "--risky");
  assert.match(risky.out, /approved 1 of 1/);
  assert.equal(readFileSync(logs[COUNT - 1], "utf8"), '"1"\n');
  assert.match((await kairos("agent", "approvals")).out, new RegExp(`^0 open permission prompts; ${COUNT} live agents read`));
  t.diagnostic(`approvals over ${COUNT} agents ${listed.ms} ms; approve --all of ${COUNT - 1} prompts ${all.ms} ms`);
});
