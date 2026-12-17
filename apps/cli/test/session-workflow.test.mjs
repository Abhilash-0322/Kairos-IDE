// A real subprocess CLI, kairosd and PTY lifecycle sanity check. Run through
// pnpm run heavy with KAIROS_PTY_BIN, after integration releases its hold.
// This exercises spike resume only. Provider conversation resume has its own
// daemon contract and must never be inferred from this result.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXIT } from "@kairos/cli";
import { startReady, tempSupport } from "../../../services/kairosd/test/helpers.mjs";

const MAIN = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const hostBin = process.env.KAIROS_PTY_BIN;

test("subprocess CLI create/list/attach/terminate/resume preserves one runtime per command", {
  skip: hostBin ? false : "needs a PTY host binary in KAIROS_PTY_BIN",
  timeout: 120_000,
}, async (t) => {
  const support = tempSupport(t);
  await startReady(t, support, [], { hostBin });
  const children = [];
  t.after(async () => {
    for (const proc of children) {
      if (proc.child.exitCode === null && proc.child.signalCode === null) proc.child.kill("SIGKILL");
      await proc.done;
    }
  });
  const launch = (args) => {
    const child = spawn(process.execPath, [MAIN, ...args], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    const done = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal, out, err }));
    });
    const proc = { child, done, out: () => out, err: () => err };
    children.push(proc);
    return proc;
  };
  const command = async (args) => {
    // Support/json go before `--`, so the session never receives CLI flags.
    const at = args.indexOf("--");
    const flags = ["--support", support, "--json"];
    const proc = launch(at === -1 ? [...args, ...flags] : [...args.slice(0, at), ...flags, ...args.slice(at)]);
    proc.child.stdin.end();
    const result = await proc.done;
    assert.equal(result.code, EXIT.ok, result.err);
    return JSON.parse(result.out);
  };
  const waitFor = async (condition, description) => {
    while (!(await condition())) {
      assert.ok(!t.signal.aborted, description);
      await sleep(25, undefined, { signal: t.signal });
    }
  };
  const task = randomUUID();
  const script = 'printf "READY\\n"; while IFS= read -r line; do printf "RECEIVED:%s\\n" "$line"; done';
  const created = await command(["session", "create", "--task", task, "--agent", "workflow", "--cwd", "/tmp",
    "--resume-arg", "/bin/sh", "--resume-arg=-c", `--resume-arg=${script}`, "--", "/bin/sh", "-c", script]);
  const key = created.response.body;
  const replay = await command(["retry", created.command_id]);
  assert.deepEqual(replay.response.body, key);
  const listed = await command(["session", "list", "--task", task]);
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].session_id, key.session_id);

  const attached = launch(["session", "attach", key.session_id, "--support", support]);
  await waitFor(() => attached.err().includes("attached to") && attached.out().includes("READY"), "attach output missing");
  attached.child.stdin.write("workflow-input\n");
  await waitFor(() => attached.out().includes("RECEIVED:workflow-input"), "PTY did not receive CLI input");
  attached.child.stdin.end();
  assert.equal((await attached.done).code, EXIT.ok, attached.err());

  await command(["session", "terminate", key.session_id, "--grace-ms", "200"]);
  await waitFor(async () => (await command(["session", "list", "--task", task])).sessions.every((s) => s.state === "exited"), "runtime did not exit");
  const resumed = await command(["session", "resume", key.session_id]);
  assert.equal(resumed.response.body.session_id, key.session_id);
  assert.equal(resumed.response.body.runtime_epoch, key.runtime_epoch + 1);
  const resumedReplay = await command(["retry", resumed.command_id]);
  assert.deepEqual(resumedReplay.response.body, resumed.response.body);
  const records = JSON.parse(readFileSync(join(support, "run", "spike-sessions.json"), "utf8")).sessions;
  assert.equal(records.filter((s) => s.task_id === task).length, 2, "create and resume each spawned exactly one runtime");
  const journal = JSON.parse(readFileSync(join(support, "cli", "commands", `${resumed.command_id}.json`), "utf8"));
  assert.equal(journal.type, "session.resume");
  assert.equal(journal.status, "done");
  await command(["session", "terminate", key.session_id, "--grace-ms", "200"]);
  t.diagnostic("CLI subprocesses: create and retry, list, attached PTY output/input, terminate, resume and retry; 2 runtime records, no duplicate spawn");
});
