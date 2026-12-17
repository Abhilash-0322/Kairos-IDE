#!/usr/bin/env node
// SC1 and SC12 drills a person runs (KAI-010): sleep and wake, logout, and
// reboot. They can't be automated, because each needs someone at the keyboard.
// `prepare` installs kairosd and the Rust host as test-label LaunchAgents with
// one heartbeat agent. The person sleeps the Mac, logs out, or reboots. `check`
// records what happened, and `cleanup` removes everything.
// See conformance/survival/HUMAN_DRILLS.md for the copy-paste steps.
//
// State lives in ~/Library/Caches/kairos/human-drill, outside ~/Documents (a
// launchd job cannot read there; see launchd.mjs stageKairosd), and survives
// logout and reboot. For logout and reboot, the plists go in
// ~/Library/LaunchAgents, so kairosd starts at the next login as the product
// does. `cleanup` removes them.
//
// Usage: node conformance/survival/human-drill.mjs prepare sleep-wake|logout|reboot [--host-bin <kairos-pty>]
//        node conformance/survival/human-drill.mjs check
//        node conformance/survival/human-drill.mjs cleanup
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connect, helloBody, readToken, waitForReady } from "./client/ksp-client.mjs";
import { analyzeHeartbeat, countStarts } from "./heartbeat-analyze.mjs";
import { ServicePair, TEST_LABEL_ROOT, agentsOf, bootout, jobPid, sleepsSince, stageKairosd, testUnits } from "./launchd.mjs";
import { workloadArgv } from "./stub-host.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const repo = join(here, "..", "..");
export const DRILL_ROOT = join(homedir(), "Library", "Caches", "kairos", "human-drill");
const AGENTS_DIR = join(homedir(), "Library", "LaunchAgents");
export const DRILL_PREFIX = `${TEST_LABEL_ROOT}drill`;
export const DRILLS = {
  "sleep-wake": { spansLogin: false, expect: "the agent keeps its PID and the same session; the heartbeat resumes after wake; nothing replays" },
  logout: { spansLogin: true, expect: "measured, not assumed: whether logout ends the agent, and if it does, kairosd says so (orphaned, with remediation) at the next login; nothing replays" },
  reboot: { spansLogin: true, expect: "reboot ends runtimes (SC12): at the next login kairosd starts, reports the session orphaned with remediation, and offers explicit resume; nothing replays" },
};
const stateFile = join(DRILL_ROOT, "state.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};
const bootTime = () => execFileSync("sysctl", ["-n", "kern.boottime"], { encoding: "utf8" }).trim();

export function cleanup() {
  const left = bootout(testUnits(DRILL_PREFIX));
  if (existsSync(AGENTS_DIR)) {
    for (const name of readdirSync(AGENTS_DIR)) if (name.startsWith(`${DRILL_PREFIX}.`)) rmSync(join(AGENTS_DIR, name), { force: true });
  }
  const stray = spawnSync("pgrep", ["-f", DRILL_ROOT], { encoding: "utf8" }).stdout.trim();
  for (const pid of stray ? stray.split("\n") : []) spawnSync("kill", ["-9", pid]);
  // Keep finished results; remove everything else.
  if (existsSync(DRILL_ROOT)) {
    for (const name of readdirSync(DRILL_ROOT)) if (!name.startsWith("result-")) rmSync(join(DRILL_ROOT, name), { recursive: true, force: true });
  }
  return left;
}

async function ksp(support, fn) {
  const c = await connect(join(support, "run", "ksp.sock"), { timeoutMs: 10_000 });
  try {
    const hello = await c.request("hello", helloBody(readToken(support), { client: { name: "human-drill", version: "0.0.0" } }));
    if (!hello.ok) throw new Error(`hello: ${hello.error.code}`);
    return await fn(c);
  } finally {
    c.close();
  }
}

async function ready(support, deadlineMs) {
  const started = Date.now();
  for (;;) {
    try {
      const r = await waitForReady(join(support, "run", "ksp.sock"), readToken(support), { deadlineMs: 1_000 });
      r.client.close();
      return r.hello.body.daemon_epoch;
    } catch (error) {
      if (Date.now() - started > deadlineMs) throw error;
      await sleep(250);
    }
  }
}

async function prepare(drill, hostBin) {
  if (!DRILLS[drill]) throw new Error(`unknown drill ${drill}; one of ${Object.keys(DRILLS).join(", ")}`);
  if (!existsSync(hostBin)) throw new Error(`no host binary at ${hostBin} (cargo build --release --locked -p kairos-pty)`);
  cleanup();
  mkdirSync(DRILL_ROOT, { recursive: true });
  const work = join(DRILL_ROOT, "w");
  mkdirSync(work);
  copyFileSync(join(here, "heartbeat.mjs"), join(work, "heartbeat.mjs"));
  const pair = new ServicePair({
    root: DRILL_ROOT,
    prefix: DRILL_PREFIX,
    tag: drill,
    hostBin,
    kairosdMain: stageKairosd(repo, join(DRILL_ROOT, "kairosd")),
    plistDir: DRILLS[drill].spansLogin ? AGENTS_DIR : DRILL_ROOT,
  });
  pair.install();
  await ready(pair.support, 30_000);
  const argv = workloadArgv("heartbeat", work);
  argv[1] = join(work, "heartbeat.mjs");
  const created = await ksp(pair.support, (c) =>
    c.request("session.create", { command_id: `drill-${drill}`, argv, cwd: work, env: { PATH: "/usr/bin:/bin", TERM: "xterm-256color", HOME: work }, cols: 80, rows: 24, task_id: "KAI-010", agent_id: `drill-${drill}`, resume_argv: ["/bin/sh", "-c", "echo resumed; exec sleep 3600"] }),
  );
  if (!created.ok) throw new Error(`session.create: ${created.error.code} ${created.error.message}`);
  const hostPid = await (async () => {
    for (let i = 0; i < 100; i += 1) {
      const pid = pair.pid("host");
      if (pid) return pid;
      await sleep(50);
    }
    throw new Error("no host job PID");
  })();
  await sleep(500);
  const state = {
    drill,
    preparedAt: Date.now(),
    preparedIso: new Date().toISOString(),
    bootTime: bootTime(),
    labels: pair.labels,
    support: pair.support,
    work,
    key: { session_id: created.body.session_id, runtime_epoch: created.body.runtime_epoch },
    pids: { kairosd: pair.pid("kairosd"), host: hostPid, agent: agentsOf(hostPid)[0] ?? null },
    plists: pair.files,
  };
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  return state;
}

async function check() {
  if (!existsSync(stateFile)) throw new Error(`no drill prepared (${stateFile} is missing); run prepare first`);
  const state = JSON.parse(readFileSync(stateFile, "utf8"));
  const now = Date.now();
  let daemonEpoch = null;
  let readyError = null;
  try {
    daemonEpoch = await ready(state.support, 60_000);
  } catch (error) {
    readyError = error.message;
  }
  const view = daemonEpoch === null ? null : await ksp(state.support, async (c) => (await c.request("session.list")).body.sessions.filter((s) => s.session_id === state.key.session_id));
  const side = existsSync(join(state.work, "heartbeat.side")) ? readFileSync(join(state.work, "heartbeat.side"), "utf8") : "";
  const beat = analyzeHeartbeat(side, { from: state.preparedAt, to: now });
  const starts = countStarts(join(state.work, "effects.log"));
  const agentAlive = state.pids.agent ? alive(state.pids.agent) && (spawnSync("ps", ["-ww", "-o", "command=", "-p", String(state.pids.agent)], { encoding: "utf8" }).stdout.includes(state.work)) : false;
  const first = view?.find((s) => s.runtime_epoch === state.key.runtime_epoch) ?? null;
  const observed = {
    rebooted: bootTime() !== state.bootTime,
    kairosd: { before: state.pids.kairosd, now: jobPid(state.labels.kairosd), readyError, daemonEpoch },
    host: { before: state.pids.host, now: jobPid(state.labels.host) },
    agent: { pid: state.pids.agent, alive: agentAlive },
    session: first ? { state: first.state, remediation: first.remediation ?? null } : null,
    heartbeat: { maxGapMs: beat.maxGapMs, lastTickMsAgo: beat.lastAt === null ? null : now - beat.lastAt, discontinuities: beat.discontinuities, starts },
    sleeps: sleepsSince(state.preparedAt),
  };
  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
  check("kairosd is up and answering", daemonEpoch !== null, readyError ?? `daemon_epoch ${daemonEpoch}`);
  check("no replay: the workload started exactly once", starts === 1, String(starts));
  // Honesty, every drill: kairosd never reports a dead agent as running.
  check("kairosd's session state matches the agent", agentAlive ? first?.state === "running" : first !== null && first.state !== "running", JSON.stringify({ agentAlive, session: observed.session }));
  if (state.drill === "sleep-wake") {
    check("the Mac actually slept (pmset: Entering Sleep state, not DarkWake)", observed.sleeps.length > 0, JSON.stringify(observed.sleeps.slice(0, 3)));
    check("the agent survived with the same PID", agentAlive, String(state.pids.agent));
    check("the host job is the same process", observed.host.now === state.pids.host, JSON.stringify(observed.host));
    check("the heartbeat advanced after wake (last tick under 2 s ago)", observed.heartbeat.lastTickMsAgo !== null && observed.heartbeat.lastTickMsAgo < 2_000, String(observed.heartbeat.lastTickMsAgo));
  } else {
    if (state.drill === "reboot") check("the Mac actually rebooted (kern.boottime changed)", observed.rebooted, `${state.bootTime} -> ${bootTime()}`);
    check("kairosd came back at login from its LaunchAgent (RunAtLoad)", observed.kairosd.now !== null && observed.kairosd.now !== state.pids.kairosd, JSON.stringify(observed.kairosd));
    if (!agentAlive) check("an ended agent is shown orphaned with remediation, not silently lost", first?.state === "orphaned" && Boolean(first.remediation), JSON.stringify(observed.session));
  }
  const result = { drill: state.drill, preparedAt: state.preparedIso, checkedAt: new Date(now).toISOString(), expect: DRILLS[state.drill].expect, pass: checks.every((c) => c.ok), checks, observed };
  const out = join(DRILL_ROOT, `result-${state.drill}-${new Date(now).toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  return { result, out };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, drill] = process.argv.slice(2);
  const flag = (name, fallback) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback);
  try {
    if (process.platform !== "darwin") throw new Error("these drills are macOS only; systemd and Windows drills are Phase P");
    if (command === "prepare") {
      const state = await prepare(drill, flag("--host-bin", join(repo, "target", "release", "kairos-pty")));
      console.log(`PREPARED ${state.drill}: kairosd ${state.pids.kairosd}, host ${state.pids.host}, agent ${state.pids.agent}, session ${state.key.session_id}`);
      console.log(`Expect: ${DRILLS[state.drill].expect}`);
    } else if (command === "check") {
      const { result, out } = await check();
      for (const c of result.checks) console.log(`${c.ok ? "ok  " : "FAIL"} ${c.name}: ${c.detail}`);
      console.log(`${result.pass ? "PASS" : "FAIL"} ${result.drill}; result ${out}`);
      process.exitCode = result.pass ? 0 : 1;
    } else if (command === "cleanup") {
      const left = cleanup();
      console.log(left.length ? `CLEANUP left loaded: ${left.join(", ")}` : `CLEANED UP; results kept in ${DRILL_ROOT}`);
    } else {
      console.error("usage: human-drill.mjs prepare sleep-wake|logout|reboot [--host-bin <kairos-pty>] | check | cleanup");
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(`human-drill: ${error.message}`);
    process.exitCode = 1;
  }
}
