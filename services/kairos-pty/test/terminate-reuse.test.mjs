// A terminate's force-kill loop must never kill the next session that gets its terminal device.
//
// This is the Node form of the ST-13 failures (expected 'running', got 'exiting'). ST-12 ends
// with pty.terminate grace_ms 0 and moves on. The host's force loop then walks the process table
// by session tree, which includes every process whose terminal is the session's tty name. node-pty
// closes the master before it reports exit, so by the time the session reads `exiting`, macOS may
// already have handed that device to the next openpty. A walk that samples after that matches the
// next session's command and SIGKILLs it.
//
// Forced order, no host hook: the host runs `ps` from PATH, so a wrapper that waits 300 ms
// before /bin/ps makes every walk sample late. The next session is spawned the moment the old
// one reads `exiting`, so the old loop's walk samples after the new command is on the terminal.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { spawnChild, startHost } from "../../../conformance/pty/lib/harness.mjs";

const ROUNDS = 5;
const PS_DELAY_S = "0.3";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const ttyOf = (pid) => {
  try {
    return execFileSync("/bin/ps", ["-o", "tty=", "-p", String(pid)], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
};

test("a terminate's force loop never kills the next session on a reused terminal device", { skip: process.platform === "win32" ? "no terminal device names on Windows" : false, timeout: 120_000 }, async (t) => {
  const bin = mkdtempSync(join(tmpdir(), "kpty-slowps-"));
  writeFileSync(join(bin, "ps"), `#!/bin/sh\nsleep ${PS_DELAY_S}\nexec /bin/ps "$@"\n`);
  chmodSync(join(bin, "ps"), 0o755);
  const host = await startHost({ model: "none", name: "node", extraEnv: { PATH: `${bin}:${process.env.PATH}` } });
  const c = await host.connect({ epoch: 1 });
  const rounds = [];
  try {
    let victim = await spawnChild(c, "counter", [5]);
    await c.waitOutput(victim.key, "C2;");
    for (let round = 0; round < ROUNDS; round += 1) {
      const victimTty = ttyOf(victim.response.pid);
      const from = c.events.length;
      await c.request("pty.terminate", { ...victim.key, grace_ms: 0 });
      await c.waitEvent("session.state", (body) => body.session_id === victim.key.session_id && body.state === "exiting", 10_000, "the terminated session reads exiting", from);
      // Spawn at once: the old device is free from here on unless the host still holds it.
      const next = await spawnChild(c, "counter", [5]);
      const nextPid = next.response.pid;
      const nextTty = ttyOf(nextPid);
      await c.waitExit(victim.key, 10_000, "the terminated session ends");
      // The old force loop runs at most grace_ms + 1 s after the terminate; outlast it.
      await sleep(1_500);
      const row = (await c.request("session.list", {})).sessions.find((s) => s.session_id === next.key.session_id);
      const result = { round, victimTty, nextTty, reused: victimTty !== "" && victimTty === nextTty, nextState: row?.state, nextAlive: alive(nextPid), nextExit: c.stream(next.key).exit ?? null };
      rounds.push(result);
      victim = next;
      if (result.nextState !== "running" || !result.nextAlive) {
        // The next session is gone; nothing is left to terminate in a further round.
        break;
      }
    }
    await c.request("pty.terminate", { ...victim.key, grace_ms: 0 }).catch(() => {});
    await c.waitExit(victim.key, 10_000).catch(() => {});
  } finally {
    await c.close().catch(() => {});
    await host.stop();
    rmSync(bin, { recursive: true, force: true });
  }
  t.diagnostic(`rounds: ${JSON.stringify(rounds.map(({ round, victimTty, nextTty, nextState }) => ({ round, victimTty, nextTty, nextState })))}`);
  const killed = rounds.filter((r) => r.nextState !== "running" || !r.nextAlive);
  assert.deepEqual(killed, [], `the next session must keep running in every round: ${JSON.stringify(rounds)}`);
});
