// KAI-191 (M12 section 13): cluster nodes in kairosd. A shell script stands in for ssh: it answers
// `ssh -G`, runs a live node's command in this computer's own shell, hangs for a dead node, and refuses
// for a locked one. No test connects anywhere or reads the user's SSH config.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ksp } from "@kairos/ksp";
import { parseDevices } from "@kairos/remote";
import { LaunchDevicesMonitor } from "../dist/launch-devices.js";
import { NOT_YET, NodeService } from "../dist/nodes/service.js";
import { startDaemon } from "../dist/daemon.js";
import { socketPath } from "./helpers.mjs";

const STATUS = readFileSync(new URL("../../../packages/remote/test/fixtures/status-peers.json", import.meta.url), "utf8");
const MINI = "nExample2CNTRL";
const tailnet = parseDevices(STATUS);
const GATEWAY = tailnet.devices.find((d) => d.id === MINI).dnsName;

const FAKE_SSH = `
echo "$*" | head -n 1 >> "$FAKE/calls"
if [ "$1" = -G ]; then
  case "$2" in
    tunnel) echo "hostname ${GATEWAY}" ;;
    elsewhere) echo "hostname 198.51.100.9" ;;
    build-*) echo "hostname 192.0.2.2"; echo "proxyjump tunnel" ;;
    *) exit 255 ;;
  esac
  exit 0
fi
case " $* " in *" -O stop "*) exit 0 ;; esac
while [ "$2" != -- ]; do shift; done
case "$1" in
  build-dead) sleep 300 & echo $! >> "$FAKE/sleepers"; wait ;;
  build-locked) echo "me@192.0.2.2: Permission denied (publickey)." >&2; exit 255 ;;
  *) exec /bin/sh -c "$3" ;;
esac
`;

function setup(t, hosts, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kn-"));
  mkdirSync(join(dir, ".ssh"));
  writeFileSync(join(dir, ".ssh", "config"), hosts.map((h) => `Host ${h}\n`).join(""));
  writeFileSync(join(dir, "ssh.sh"), FAKE_SSH);
  const nodes = new NodeService({
    home: dir, ...options,
    spawn: (file, args, opts) => {
      assert.equal(file, "/usr/bin/ssh");
      return spawn("/bin/sh", [join(dir, "ssh.sh"), ...args], { ...opts, env: { ...process.env, FAKE: dir } });
    },
  });
  t.after(async () => { await nodes.stop(); rmSync(dir, { recursive: true, force: true }); });
  const lines = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").trim().split("\n") : []);
  return {
    nodes,
    calls: (pattern) => lines("calls").filter((line) => pattern.test(line)).length,
    sleepers: () => lines("sleepers").map(Number),
  };
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check, what) {
  for (let i = 0; i < 200; i += 1) { if (check()) return; await sleep(25); }
  assert.fail(`timed out: ${what}`);
}

test("nodes list under their gateway; a locked and a dead one say why, in time, and the answer is reused", { timeout: 60_000 }, async (t) => {
  let now = 1_000;
  const { nodes, calls, sleepers } = setup(t, ["tunnel", "build-2", "elsewhere", "build-locked", "build-dead", "broken"], { probeTimeoutMs: 1_500, now: () => now });
  const monitor = new LaunchDevicesMonitor({ read: async () => ({ state: "running", note: null, tailnet }) }, () => now, () => "mac");
  const before = await monitor.devices();
  assert.ok(before.devices.every((d) => !("nodes" in d)), "absent without a source");
  monitor.useNodes(nodes);
  const view = await monitor.devices();
  const mini = view.devices.find((d) => d.device_id === MINI);
  assert.deepEqual(mini.nodes, [
    { node: "build-2", gateway: true, host: "192.0.2.2", launchable: true, reason: null },
    { node: "build-locked", gateway: true, host: "192.0.2.2", launchable: false, reason: 'It refused your SSH key: "ssh build-locked" must work without a password' },
    { node: "build-dead", gateway: true, host: "192.0.2.2", launchable: false, reason: "It did not answer over SSH in time" },
  ]);
  const { nodes: _nodes, ...row } = mini;
  assert.deepEqual(row, before.devices.find((d) => d.device_id === MINI), "the device's own row does not change");
  assert.ok(view.devices.filter((d) => d.device_id !== MINI).every((d) => !("nodes" in d)));
  await until(() => sleepers().length === 1 && !alive(sleepers()[0]), "a timed-out ssh takes its gateway's ssh with it");
  assert.equal(calls(/ready/), 3);
  now += 29_000;
  await monitor.devices();
  assert.equal(calls(/ready/), 3, "an answer is reused for 30 s");
  await monitor.devices(0);
  assert.equal(calls(/ready/), 6, "Refresh asks again");
});

test("an answer slower than the budget is kept for the next request", { timeout: 60_000 }, async (t) => {
  const { nodes, calls } = setup(t, ["build-dead"], { probeTimeoutMs: 1_500 });
  const [first] = (await nodes.behind(tailnet.devices, { budgetMs: 500 })).get(MINI);
  assert.deepEqual([first.launchable, first.reason], [false, NOT_YET]);
  const [second] = (await nodes.behind(tailnet.devices)).get(MINI);
  assert.match(second.reason, /in time/);
  assert.equal(calls(/ready/), 1, "one probe answers both");
});

test("the load stream starts once, is shared, ends when unused, starts again, and dies with stop", { timeout: 60_000 }, async (t) => {
  const jobs = [{ name: "a", state: "running", exit_code: null, started_at: null, ended_at: null }, { name: "b", state: "waiting", exit_code: null, started_at: null, ended_at: null }];
  const { nodes, calls } = setup(t, ["build-2"], { idleMs: 1_000, listJobs: async (_runner, node) => (node === "build-2" ? jobs : null) });
  const [a, b] = await Promise.all([nodes.sample("build-2"), nodes.sample("build-2")]);
  assert.deepEqual(a, b);
  assert.ok(a.cpu_core_count >= 1 && a.memory_total_bytes > 0 && a.memory_used_fraction > 0 && a.memory_used_fraction <= 1, JSON.stringify(a));
  assert.ok(a.cpu_used_fraction >= 0 && a.cpu_used_fraction <= 1);
  assert.equal(a.live_agent_count, 1, "the node's running jobs");
  assert.equal(a.trend, "steady");
  await nodes.sample("build-2");
  assert.equal(calls(/kairos|LC_ALL/), 1, "one ssh session");
  assert.deepEqual(nodes.activity.streaming, ["build-2"]);
  await until(() => nodes.activity.streaming.length === 0 && nodes.activity.processes === 0, "an unused stream ends");
  await nodes.sample("build-2");
  assert.equal(calls(/kairos|LC_ALL/), 2);
  await nodes.stop();
  assert.deepEqual(nodes.activity, { processes: 0, streaming: [] });
  await assert.rejects(nodes.sample("build-2"), (e) => /stopping/.test(JSON.stringify(e) + e.message));
});

test("a silent or refusing node answers E_NODE_UNREACHABLE, without knocking again at once, and leaves no process", { timeout: 60_000 }, async (t) => {
  let now = 1_000;
  const { nodes, calls, sleepers } = setup(t, ["build-dead", "build-locked"], { silentMs: 500, now: () => now });
  const code = (pattern) => (error) => { assert.equal((error.kspError ?? error.error ?? error).code, "E_NODE_UNREACHABLE"); assert.match((error.kspError ?? error.error ?? error).message, pattern); return true; };
  await assert.rejects(nodes.sample("build-dead"), code(/in time/));
  await assert.rejects(nodes.sample("build-locked"), code(/refused your SSH key/));
  await assert.rejects(nodes.sample("build-locked"), code(/refused your SSH key/));
  assert.equal(calls(/build-locked/), 1, "the same answer for ten seconds");
  now += 10_001;
  await assert.rejects(nodes.sample("build-locked"), code(/refused your SSH key/));
  assert.equal(calls(/build-locked/), 2);
  await until(() => sleepers().every((pid) => !alive(pid)), "the dead node's processes are gone");
});

test("node.status, launch.devices and capacity.get round-trip through a strict kairosd, whose stop ends every ssh", { timeout: 90_000 }, async (t) => {
  const screens = [{ label: "ubuntu", kind: "vm", port: 5901, available: true, note: null }];
  const { nodes, sleepers } = setup(t, ["tunnel", "build-2", "build-locked", "build-dead"], { probeTimeoutMs: 1_000, listScreens: async () => screens, listJobs: async () => { throw new Error("no jobs folder"); } });
  const dir = mkdtempSync(join(tmpdir(), "kd-"));
  const support = join(dir, "s");
  const monitor = new LaunchDevicesMonitor({ read: async () => ({ state: "running", note: null, tailnet }) }, Date.now, () => "mac");
  const daemon = await startDaemon({ support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: () => {}, testLaunchDevices: monitor, testNodes: nodes });
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  t.after(async () => { c.close(); daemon.stop(); await daemon.stopped; rmSync(dir, { recursive: true, force: true }); });
  const hello = await c.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "desktop", capabilities: [] });
  assert.equal(hello.ok, true, JSON.stringify(hello.error));

  const devices = await c.request("launch.devices", {});
  assert.equal(devices.ok, true, JSON.stringify(devices.error));
  assert.deepEqual(devices.body.devices.find((d) => d.device_id === MINI).nodes.map((n) => [n.node, n.launchable]), [["build-2", true], ["build-locked", false], ["build-dead", false]]);

  const status = await c.request("node.status", { node: "build-2" });
  assert.equal(status.ok, true, JSON.stringify(status.error));
  assert.equal(status.body.reachable, true);
  assert.ok(status.body.os && status.body.arch && status.body.disk_free_bytes > 0, JSON.stringify(status.body));
  assert.deepEqual([status.body.screens, status.body.jobs], [screens, []], "a failed job list is empty, not an error");
  const locked = await c.request("node.status", { node: "build-locked" });
  assert.deepEqual([locked.ok, locked.body.reachable, locked.body.screens], [true, false, []]);
  assert.match(locked.body.note, /refused your SSH key/);
  assert.equal((await c.request("node.status", { node: "not-configured" })).error.code, "E_NOT_FOUND");

  const load = await c.request("capacity.get", { node: "build-2" });
  assert.equal(load.ok, true, JSON.stringify(load.error));
  assert.equal("session_slots" in load.body, false);
  const refused = await c.request("capacity.get", { node: "build-locked" });
  assert.deepEqual([refused.error.code, refused.error.retryable], ["E_NODE_UNREACHABLE", true]);
  assert.equal((await c.request("capacity.get", {})).ok, true, "this Mac's own reading still answers");

  const waiting = c.request("capacity.get", { node: "build-dead" }).catch(() => null);
  await until(() => nodes.activity.streaming.includes("build-dead") && sleepers().length >= 2, "a stream waits for a dead node");
  c.close();
  daemon.stop();
  await daemon.stopped;
  await waiting;
  assert.deepEqual(nodes.activity, { processes: 0, streaming: [] });
  await until(() => sleepers().every((pid) => !alive(pid)), "no ssh outlives kairosd");
});
