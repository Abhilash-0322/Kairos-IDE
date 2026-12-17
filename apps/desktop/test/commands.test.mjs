// M15 section 6.5: one command_id per click, kept until a terminal outcome;
// retries carry the same id at most once per second; E_IN_PROGRESS is never a
// failure; review stops retrying.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runCommand, CommandError } from "../dist/renderer/commands.js";

const noSleep = () => Promise.resolve();
let ids = 0;
const mint = () => `cmd-${++ids}`;

test("a first-try success mints one command_id and finishes done", async () => {
  const bodies = [];
  const phase = await runCommand({
    type: "session.resume",
    progressLabel: "Resuming…",
    call: async (_t, body) => {
      bodies.push(body);
      return { session_id: "s1", runtime_epoch: 2 };
    },
    body: (commandId) => ({ command_id: commandId, session_id: "s1" }),
    onPhase: () => {},
    sleep: noSleep,
    mintId: mint,
  });
  assert.equal(phase.phase, "done");
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].command_id, "cmd-1");
});

test("a lost response retries with the SAME command_id", async () => {
  const bodies = [];
  let failures = 2;
  const phase = await runCommand({
    type: "session.create",
    progressLabel: "Launching…",
    call: async (_t, body) => {
      bodies.push(body);
      if (failures-- > 0) throw new CommandError("E_DAEMON_UNAVAILABLE", "dropped", true);
      return { agent_id: "a1" };
    },
    body: (commandId) => ({ command_id: commandId, task_id: "t1" }),
    onPhase: () => {},
    sleep: noSleep,
    mintId: mint,
  });
  assert.equal(phase.phase, "done");
  assert.equal(bodies.length, 3);
  assert.ok(bodies.every((b) => b.command_id === "cmd-2"));
});

test("retries wait at least one second", async () => {
  const waits = [];
  let failures = 1;
  await runCommand({
    type: "session.terminate",
    progressLabel: "Terminating…",
    call: async () => {
      if (failures-- > 0) throw new CommandError("E_DAEMON_UNAVAILABLE", "dropped", true);
      return {};
    },
    body: (commandId) => ({ command_id: commandId }),
    onPhase: () => {},
    sleep: async (ms) => waits.push(ms),
    mintId: mint,
  });
  assert.ok(waits.every((ms) => ms >= 1_000));
});

test("E_IN_PROGRESS is never a failure; review stops retrying", async () => {
  let calls = 0;
  const phases = [];
  const phase = await runCommand({
    type: "session.resume",
    progressLabel: "Resuming…",
    call: async () => {
      calls += 1;
      if (calls < 3) throw new CommandError("E_IN_PROGRESS", "still open", false, {});
      throw new CommandError("E_IN_PROGRESS", "needs review", false, { phase: "review" });
    },
    body: (commandId) => ({ command_id: commandId }),
    onPhase: (p) => phases.push(p.phase),
    sleep: noSleep,
    mintId: mint,
  });
  assert.equal(phase.phase, "review");
  assert.equal(calls, 3); // No retry after the review response.
});

test("a non-retryable refusal fails terminally", async () => {
  const phase = await runCommand({
    type: "session.resume",
    progressLabel: "Resuming…",
    call: async () => {
      throw new CommandError("E_RESUME_NOT_AVAILABLE", "no conversation", false);
    },
    body: (commandId) => ({ command_id: commandId }),
    onPhase: () => {},
    sleep: noSleep,
    mintId: mint,
  });
  assert.equal(phase.phase, "failed");
  assert.ok(phase.message.includes("E_RESUME_NOT_AVAILABLE"));
});
