// KAI-156 lane E: `kairos session create --exit-when-idle <minutes>` and `--exit-when-done` put
// provider_options.idle_exit_minutes on the launch (kairosd ends the session once its agent sat idle
// that long); `kairos session list` says when kairosd ended a session for idle.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EXIT, run } from "@kairos/cli";
import { cli, startFake } from "./fake-kairosd.mjs";

const EXIT_RECORD = { output_complete: true, tree_clean: true, survivors: [], final_seq: 0 };
const TASK = "01a1f5b2-c013-768e-b0ba-f7a46c27e645";

test("--exit-when-idle N and --exit-when-done ride provider_options.idle_exit_minutes", async (t) => {
  const fake = await startFake(t, { servesReceipts: true, providerTasks: [{ task_id: TASK, key: "KAI-7" }] });
  const idle = await cli(run, ["session", "create", "--support", fake.support, "--task", TASK, "--provider", "codex", "--binary", "/usr/local/bin/codex", "--exit-when-idle", "15"]);
  assert.equal(idle.code, EXIT.ok, idle.err);
  assert.deepEqual(fake.createBodies[0].provider_options, { binary: "/usr/local/bin/codex", argv: [], idle_exit_minutes: 15 });
  const done = await cli(run, ["session", "create", "--support", fake.support, "--task", TASK, "--provider", "claude", "--exit-when-done", "--role", "engineering"]);
  assert.equal(done.code, EXIT.ok, done.err);
  assert.deepEqual(fake.createBodies[1].provider_options, { argv: [], role: "engineering", idle_exit_minutes: 0 });
  const plain = await cli(run, ["session", "create", "--support", fake.support, "--task", TASK, "--provider", "codex", "--binary", "/usr/local/bin/codex"]);
  assert.equal(plain.code, EXIT.ok, plain.err);
  assert.equal("idle_exit_minutes" in fake.createBodies[2].provider_options, false, "no flag, no idle exit");
  for (const [argv, pattern] of [
    [["--task", TASK, "--provider", "codex", "--binary", "/c", "--exit-when-idle", "-1"], /--exit-when-idle must be an integer from 0 to 1440/],
    [["--task", TASK, "--provider", "codex", "--binary", "/c", "--exit-when-idle", "1441"], /from 0 to 1440/],
    [["--task", TASK, "--provider", "codex", "--binary", "/c", "--exit-when-idle", "2.5"], /from 0 to 1440/],
    [["--task", TASK, "--provider", "codex", "--binary", "/c", "--exit-when-idle", "5", "--exit-when-done"], /contradict/],
    [["--task", TASK, "--agent", "01a1f5b2-c013-768e-b0ba-f7a46c27e6aa", "--exit-when-done", "--", "/bin/true"], /--exit-when-done needs --provider/],
  ]) {
    const bad = await cli(run, ["session", "create", "--support", fake.support, ...argv]);
    assert.equal(bad.code, EXIT.usage, `${argv.join(" ")}: ${bad.err}`);
    assert.match(bad.err, pattern);
  }
  assert.equal(fake.createBodies.length, 3, "usage errors never reach kairosd");
});

test("session list shows an idle exit under the session; --json keeps end_cause", async (t) => {
  const fake = await startFake(t);
  fake.seed({ state: "exited", exit: { ...EXIT_RECORD, reason: "exited", exit_code: 0, signal: null }, end_cause: { reason: "idle_exit", idle_minutes: 15, idle_since: "2026-12-06T22:00:00.000Z" } });
  fake.seed({ state: "exited", exit: { ...EXIT_RECORD, reason: "terminated", exit_code: null, signal: "SIGTERM" }, end_cause: { reason: "idle_exit", idle_minutes: 0, idle_since: "2026-12-06T23:00:00.000Z" } });
  fake.seed({ state: "running" });
  const listed = await cli(run, ["session", "list", "--support", fake.support]);
  assert.equal(listed.code, EXIT.ok, listed.err);
  assert.match(listed.out, /\n {4}ended: idle exit, idle 15 min \(--exit-when-idle\), idle since 2026-12-06T22:00:00\.000Z/);
  assert.match(listed.out, /\n {4}ended: idle exit, its turn ended \(--exit-when-done\), idle since 2026-12-06T23:00:00\.000Z/);
  assert.equal(listed.out.match(/ended: idle exit/g).length, 2, "the running session has no end line");
  const json = await cli(run, ["session", "list", "--support", fake.support, "--json"]);
  assert.deepEqual(json.json().sessions.filter((s) => s.end_cause).map((s) => s.end_cause.idle_minutes).sort(), [0, 15]);
});

test("schedule add --exit-when-idle N stores idle_exit_minutes; schedule list names it", async () => {
  const { scheduleLaunchOptions } = await import("../dist/schedule.js");
  assert.deepEqual(scheduleLaunchOptions("codex", { argv: ["-c", "x=1"], exitWhenIdle: "0" }), { argv: ["-c", "x=1"], idle_exit_minutes: 0 });
  assert.deepEqual(scheduleLaunchOptions("claude", { argv: [], role: "engineering", exitWhenIdle: "30" }), { argv: [], role: "engineering", idle_exit_minutes: 30 });
  assert.equal("idle_exit_minutes" in scheduleLaunchOptions("codex", { argv: [] }), false);
  for (const bad of ["-1", "1441", "2.5", "", "ten"]) assert.throws(() => scheduleLaunchOptions("codex", { argv: [], exitWhenIdle: bad }), /--exit-when-idle must be an integer from 0 to 1440/, bad);
});

test("KAI-156 lane H: session create prints kairosd's option warnings on stderr; --json keeps them in the body", async (t) => {
  const fake = await startFake(t, { servesReceipts: true, providerTasks: [{ task_id: TASK, key: "KAI-7" }] });
  const create = ["session", "create", "--support", fake.support, "--task", TASK, "--provider", "codex", "--binary", "/usr/local/bin/codex", "--exit-when-done"];
  const quiet = await cli(run, create);
  assert.equal(quiet.code, EXIT.ok, quiet.err);
  assert.equal(quiet.err, "");
  fake.createWarnings = ["--exit-when-done will not apply: Kairos has not reviewed Codex 0.178.0.", "Second."];
  const human = await cli(run, create);
  assert.equal(human.code, EXIT.ok, human.err);
  assert.equal(human.err, `WARNING: ${fake.createWarnings[0]}\nWARNING: Second.\n`);
  const json = await cli(run, [...create, "--json"]);
  assert.equal(json.code, EXIT.ok, json.err);
  assert.deepEqual(json.json().response.body.warnings, fake.createWarnings);
  assert.equal(json.err, "");
});
