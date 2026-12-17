#!/usr/bin/env node
// SC11 soak under launchd (KAI-010): "A 24-hour soak with 10 sessions,
// including sleep and wake, shows zero process deaths. RSS growth over the
// final 12 hours stays under 1 MiB per hour for each Kairos process."
//
// kairosd and the Rust host run as test-label LaunchAgents. Ten heartbeat
// agents write 4 KiB a second each. A viewer attaches four of them, acks every
// frame, and reconnects every --reconnect-min minutes, as a UI that comes and
// goes would. Every --sample-s seconds the harness records the RSS and PID of
// each Kairos process: kairosd, the host, and every session keeper. It also
// records each agent's PID and heartbeat counter.
// - A death is any of those PIDs changing or disappearing. Zero are allowed.
// - RSS growth is the least-squares slope over the run's second half (12 h of
//   a 24 h run), per process, in KiB per hour. The limit is 1,024.
// - Sleep comes from `pmset -g log`, counting only "Entering Sleep state"
//   (not DarkWake), with its reason. A run with no sleep in it
//   reports "sleep not exercised" rather than passing that clause.
// The summary is rewritten after every sample, so a run cut short still leaves
// its evidence. Every exit path boots out the units.
//
// --sleep-at <local time> forces one sleep with `pmset sleepnow`, only when a
// wake set by `sudo pmset schedule wake` is 1 to 60 minutes ahead (sleepGate).
// AC sleep is off on Mac16,8, so without it the Mac never sleeps on its own.
//
// Run it holding the heavy lock. Deaths and RSS are not timings, so the
// quiet-window preflight is recorded before and after rather than gating:
//   pnpm run heavy -- node conformance/survival/sc11-soak.mjs --hours 8 \
//     --sleep-at 2026-11-17T04:00 --out <dir>
// Dry run: node conformance/survival/sc11-soak.mjs --minutes 10 --sample-s 10 --out <dir>
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { connect, encodeControl, helloBody, readToken, waitForReady } from "./client/ksp-client.mjs";
import { ServicePair, TEST_LABEL_ROOT, agentsOf, bootout, childrenOf, sleepsSince, stageKairosd, testUnits } from "./launchd.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const repo = join(here, "..", "..");
const PREFIX = `${TEST_LABEL_ROOT}sc11`;
export const RSS_LIMIT_KIB_PER_H = 1_024;
const SESSIONS = 10;
const VIEWED = 4;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Least-squares slope of y over x. Points are [hours, KiB]; returns KiB per hour, or null below 3 points. */
export function slope(points) {
  if (points.length < 3) return null;
  const n = points.length;
  const mx = points.reduce((a, [x]) => a + x, 0) / n;
  const my = points.reduce((a, [, y]) => a + y, 0) / n;
  const sxx = points.reduce((a, [x]) => a + (x - mx) ** 2, 0);
  if (sxx === 0) return null;
  return points.reduce((a, [x, y]) => a + (x - mx) * (y - my), 0) / sxx;
}

/**
 * Wakes listed by `pmset -g sched`, as { at: epoch ms, owner }. Lines read
 * " [0]  wake at 11/17/2026 04:20:00 by 'pmset'", in local time.
 */
export function parseScheduledWakes(text) {
  const wakes = [];
  for (const m of text.matchAll(/\b(?:wake|wakepoweron|wakeorpoweron) at (\d\d)\/(\d\d)\/(\d{4}) (\d\d):(\d\d):(\d\d)(?: by '([^']*)')?/g)) {
    const [, mo, d, y, h, mi, s, owner] = m;
    wakes.push({ at: new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)).getTime(), owner: owner ?? null });
  }
  return wakes;
}

/**
 * Whether the soak may put the Mac to sleep now. It sleeps only with a wake
 * that `pmset schedule` set (owner 'pmset') between 1 and 60 minutes ahead.
 * System wakes don't count: they can be DarkWakes that put the Mac back to
 * sleep, which would stall the soak until morning.
 */
export function sleepGate(wakes, now) {
  const wake = wakes.filter((w) => w.owner === "pmset" && w.at >= now + 60_000 && w.at <= now + 3_600_000).sort((a, b) => a.at - b.at)[0];
  return wake ? { sleep: true, wakeAt: wake.at } : { sleep: false, reason: "no wake set by `sudo pmset schedule wake` between 1 and 60 minutes ahead" };
}

/** RSS in KiB and the command, for a set of PIDs; a missing PID has no entry. */
function psInfo(pids) {
  if (pids.length === 0) return {};
  const out = spawnSync("ps", ["-ww", "-o", "pid=,rss=,command=", "-p", pids.join(",")], { encoding: "utf8" }).stdout ?? "";
  return Object.fromEntries(
    out
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [pid, rss, ...command] = line.trim().split(/\s+/);
        return [Number(pid), { rssKiB: Number(rss), command: command.join(" ") }];
      }),
  );
}

const counterOf = (sideFile) => {
  if (!existsSync(sideFile)) return null;
  const lines = readFileSync(sideFile, "utf8").trimEnd().split("\n");
  const last = lines.at(-1)?.split(" ");
  return last && /^\d+$/.test(last[0]) ? { counter: Number(last[0]), at: Number(last[1]) } : null;
};

async function run() {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      hours: { type: "string" },
      minutes: { type: "string" },
      "sample-s": { type: "string", default: "60" },
      "reconnect-min": { type: "string", default: "30" },
      "host-bin": { type: "string", default: join(repo, "target", "release", "kairos-pty") },
      // Local time, e.g. 2026-11-17T04:00. The Mac sleeps once at that time, through sleepGate.
      "sleep-at": { type: "string" },
    },
  });
  const sleepAtMs = values["sleep-at"] ? new Date(values["sleep-at"]).getTime() : null;
  if (values["sleep-at"] && !Number.isFinite(sleepAtMs)) throw new Error(`--sleep-at is not a local date-time: ${values["sleep-at"]}`);
  const durationMs = values.hours ? Number(values.hours) * 3_600_000 : values.minutes ? Number(values.minutes) * 60_000 : 0;
  if (!values.out || !durationMs) throw new Error("usage: sc11-soak.mjs --out <dir> (--hours 24 | --minutes 10) [--sample-s 60] [--reconnect-min 30] [--host-bin <kairos-pty>]");
  mkdirSync(values.out, { recursive: true });
  const sampleMs = Number(values["sample-s"]) * 1_000;
  const reconnectMs = Number(values["reconnect-min"]) * 60_000;
  const stale = bootout(testUnits(PREFIX));
  if (stale.length) throw new Error(`stale test units would not boot out: ${stale.join(", ")}`);

  const dir = realpathSync(mkdtempSync(join(tmpdir(), "sc11-")));
  const pair = new ServicePair({ root: dir, prefix: PREFIX, tag: String(process.pid), hostBin: values["host-bin"], kairosdMain: stageKairosd(repo, join(dir, "kairosd")) });
  const cleanup = () => {
    pair.uninstall();
    const stray = spawnSync("pgrep", ["-f", dir], { encoding: "utf8" }).stdout.trim();
    for (const pid of stray ? stray.split("\n") : []) spawnSync("kill", ["-9", pid]);
    rmSync(dir, { recursive: true, force: true });
  };
  process.on("exit", cleanup);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => process.exit(130));
  // The watchdog allows the run plus 30 minutes, so a hung harness still ends and cleans up.
  setTimeout(() => {
    process.stderr.write("sc11-soak: watchdog fired\n");
    process.exit(124);
  }, durationMs + 30 * 60_000).unref();

  pair.install();
  const kspPath = join(pair.support, "run", "ksp.sock");
  const ready = async () => {
    const started = Date.now();
    for (;;) {
      try {
        const r = await waitForReady(kspPath, readToken(pair.support), { deadlineMs: 1_000 });
        r.client.close();
        return;
      } catch (error) {
        if (Date.now() - started > 30_000) throw error;
        await sleep(100);
      }
    }
  };
  await ready();

  // Ten gentle heartbeat agents, 4 KiB a second each; the scripts run from the temp root (TCC).
  const setup = await connect(kspPath, { timeoutMs: 10_000 });
  await setup.request("hello", helloBody(readToken(pair.support)));
  const sessions = [];
  for (let i = 0; i < SESSIONS; i += 1) {
    const work = join(dir, `w${i}`);
    mkdirSync(work);
    copyFileSync(join(here, "heartbeat.mjs"), join(work, "heartbeat.mjs"));
    const argv = [process.execPath, join(work, "heartbeat.mjs"), "--side-file", join(work, "heartbeat.side"), "--effects-file", join(work, "effects.log"), "--interval-ms", "1000", "--bytes", "4096"];
    const res = await setup.request("session.create", { command_id: `sc11-${i}`, argv, cwd: work, env: { PATH: "/usr/bin:/bin", TERM: "xterm-256color", HOME: work }, cols: 120, rows: 40, task_id: "KAI-010", agent_id: `sc11-${i}`, resume_argv: null });
    if (!res.ok) throw new Error(`session.create ${i}: ${res.error.code} ${res.error.message}`);
    sessions.push({ i, work, key: { session_id: res.body.session_id, runtime_epoch: res.body.runtime_epoch } });
  }
  setup.close();
  await sleep(1_000);
  const hostPid = pair.pid("host");
  const kairosdPid = pair.pid("kairosd");
  const keepers = childrenOf(hostPid);
  const agents = agentsOf(hostPid);
  if (agents.length !== SESSIONS) throw new Error(`expected ${SESSIONS} agents under the host, found ${agents.length}`);
  const watched = { kairosd: kairosdPid, host: hostPid, ...Object.fromEntries(keepers.map((pid, n) => [`keeper-${n}`, pid])) };

  // The viewer: attaches four sessions, acks every frame, and reconnects on a schedule.
  let viewer = null;
  let reconnects = 0;
  const viewerFrames = { count: 0 };
  const openViewer = async () => {
    const c = await connect(kspPath, {
      timeoutMs: 10_000,
      onBinary: (b) => {
        if (b.bin_type !== 0x01) return;
        viewerFrames.count += 1;
        const s = sessions.find((x) => x.key.session_id.replaceAll("-", "") === b.session_id);
        if (s) c.writeRaw(encodeControl({ v: 1, kind: "evt", type: "terminal.ack", body: { ...s.key, view_id: `sc11-${s.i}`, through_seq: b.position } }));
      },
    });
    const hello = await c.request("hello", helloBody(readToken(pair.support), { capabilities: ["terminal.stream"], client: { name: "sc11-soak", version: "0.0.0" } }));
    if (!hello.ok) throw new Error(`viewer hello: ${hello.error.code}`);
    for (const s of sessions.slice(0, VIEWED)) {
      const a = await c.request("session.attach", { ...s.key, after_seq: null, view_id: `sc11-${s.i}` });
      if (!a.ok) throw new Error(`viewer attach ${s.i}: ${a.error.code}`);
    }
    return c;
  };
  viewer = await openViewer();
  let lastReconnect = Date.now();

  const startedAt = Date.now();
  const samples = [];
  const deaths = [];
  const viewerErrors = [];
  // The forced sleep: requested once at --sleep-at, and only through sleepGate.
  const sleepStep = sleepAtMs === null ? null : { sleepAt: new Date(sleepAtMs).toISOString(), state: "pending" };
  const write = (final) => {
    const elapsedH = (Date.now() - startedAt) / 3_600_000;
    const halfH = (durationMs / 3_600_000) / 2;
    const slopes = {};
    for (const name of Object.keys(watched)) {
      const points = samples.filter((s) => s.tH >= halfH && s.rss[name] !== undefined).map((s) => [s.tH, s.rss[name]]);
      slopes[name] = slope(points);
    }
    const sleeps = sleepsSince(startedAt);
    const slept = sleeps.length > 0;
    const checks = [
      { name: "zero process deaths (kairosd, host, every keeper, every agent)", ok: deaths.length === 0, detail: JSON.stringify(deaths.slice(0, 5)) },
      { name: "every heartbeat still advancing", ok: samples.length > 0 && samples.at(-1).stalledAgents.length === 0, detail: JSON.stringify(samples.at(-1)?.stalledAgents ?? null) },
      { name: `RSS growth over the second half under ${RSS_LIMIT_KIB_PER_H} KiB/h for each Kairos process`, ok: Object.values(slopes).every((v) => v !== null && v < RSS_LIMIT_KIB_PER_H), detail: JSON.stringify(Object.fromEntries(Object.entries(slopes).map(([k, v]) => [k, v === null ? null : Math.round(v)]))) },
      { name: "sleep and wake happened during the run", ok: slept, detail: slept ? JSON.stringify(sleeps.slice(0, 5)) : "sleep not exercised: no 'Entering Sleep state' in pmset -g log during the run" },
      { name: "the viewer kept working through its reconnects", ok: viewerErrors.length === 0, detail: `${reconnects} reconnects; errors ${JSON.stringify(viewerErrors.slice(0, 3))}` },
    ];
    const summary = {
      criterion: `SC11: ${durationMs / 3_600_000} h run (M1-C14 asks 24 h), 10 sessions, sleep and wake, zero process deaths, RSS growth over the final ${durationMs / 7_200_000} h < 1 MiB/h per Kairos process`,
      final,
      plannedHours: durationMs / 3_600_000,
      elapsedHours: Number(elapsedH.toFixed(3)),
      pass: final && checks.every((c) => c.ok),
      checks,
      rssSlopeKiBPerHour: slopes,
      watched,
      agents,
      sleeps,
      sleepStep,
      samples,
      evidence: "Deaths and RSS are not timings, so the quiet-window preflight is recorded beside the run (pre.json, post.json) rather than gating it. A dry run is functional only.",
    };
    writeFileSync(join(values.out, "sc11-soak.summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
    return summary;
  };

  while (Date.now() - startedAt < durationMs) {
    const before = Date.now();
    await sleep(sampleMs);
    // Back from the forced sleep: assert user activity, so a scheduled wake becomes a full wake and the Mac stays up.
    if (sleepStep?.state === "requested" && Date.now() - before > sampleMs + 60_000) {
      spawn("caffeinate", ["-u", "-t", "60"], { stdio: "ignore", detached: true }).unref();
      Object.assign(sleepStep, { state: "woke", wokeAt: new Date().toISOString(), gapS: Math.round((Date.now() - before) / 1_000) });
    }
    if (sleepStep?.state === "pending" && Date.now() >= sleepAtMs) {
      const sched = spawnSync("pmset", ["-g", "sched"], { encoding: "utf8" }).stdout ?? "";
      const gate = sleepGate(parseScheduledWakes(sched), Date.now());
      const assertions = (spawnSync("pmset", ["-g", "assertions"], { encoding: "utf8" }).stdout ?? "").split("\n").filter((l) => /PreventSystemSleep|PreventUserIdleSystemSleep/.test(l)).map((l) => l.trim());
      if (gate.sleep) {
        Object.assign(sleepStep, { state: "requested", requestedAt: new Date().toISOString(), wakeAt: new Date(gate.wakeAt).toISOString(), assertions });
        write(false);
        spawnSync("pmset", ["sleepnow"]);
      } else {
        Object.assign(sleepStep, { state: "skipped", at: new Date().toISOString(), reason: gate.reason, sched: sched.trim().split("\n") });
      }
    }
    const pids = [...Object.values(watched), ...agents];
    const info = psInfo(pids);
    for (const [name, pid] of Object.entries(watched)) if (!info[pid] && !deaths.some((d) => d.name === name)) deaths.push({ name, pid, at: new Date().toISOString() });
    for (const pid of agents) if (!info[pid] && !deaths.some((d) => d.pid === pid)) deaths.push({ name: "agent", pid, at: new Date().toISOString() });
    // A job's PID changing also counts: launchd restarted it.
    for (const unit of ["kairosd", "host"]) {
      const now = pair.pid(unit);
      if (now !== watched[unit] && !deaths.some((d) => d.name === `${unit}-relaunch`)) deaths.push({ name: `${unit}-relaunch`, pid: now, was: watched[unit], at: new Date().toISOString() });
    }
    const now = Date.now();
    const stalledAgents = sessions.filter((s) => {
      const c = counterOf(join(s.work, "heartbeat.side"));
      return !c || now - c.at > Math.max(5_000, sampleMs);
    }).map((s) => s.i);
    samples.push({ tH: (now - startedAt) / 3_600_000, at: new Date(now).toISOString(), rss: Object.fromEntries(Object.entries(watched).map(([name, pid]) => [name, info[pid]?.rssKiB])), stalledAgents, viewerFrames: viewerFrames.count });
    if (now - lastReconnect >= reconnectMs) {
      try {
        viewer.close();
        viewer = await openViewer();
        reconnects += 1;
      } catch (error) {
        viewerErrors.push({ at: new Date(now).toISOString(), error: error.message });
      }
      lastReconnect = now;
    }
    write(false);
  }
  viewer?.close();
  const summary = write(true);
  const starts = sessions.map((s) => (existsSync(join(s.work, "effects.log")) ? readFileSync(join(s.work, "effects.log"), "utf8").split("\n").filter((l) => l.startsWith("start ")).length : 0));
  summary.starts = starts;
  if (!starts.every((n) => n === 1)) {
    summary.checks.push({ name: "each workload started exactly once", ok: false, detail: JSON.stringify(starts) });
    summary.pass = false;
  }
  writeFileSync(join(values.out, "sc11-soak.summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  const { collectSystemInfo } = await import(pathToFileURL(join(repo, "benchmarks", "result-schema", "system-info.mjs")).href);
  const record = collectSystemInfo({ suite: "service-survival" });
  record.variance = { method: "none", sampleCount: Math.max(1, samples.length), value: null };
  record.measurements = Object.keys(watched).map((name) => ({ name: `rss_kib.${name}`, unit: "KiB", samples: samples.map((s) => s.rss[name]).filter((v) => typeof v === "number"), labels: { criterion: "SC11", sample_s: String(sampleMs / 1_000) } })).filter((m) => m.samples.length > 0);
  record.labels = { mode: "launchd", host: "rust", criterion: "SC11", planned_hours: String(durationMs / 3_600_000), evidence: "quiet-window preflight only; dry runs are functional" };
  writeFileSync(join(values.out, "sc11-soak.result.json"), `${JSON.stringify(record, null, 2)}\n`);
  for (const c of summary.checks) process.stderr.write(`${c.ok ? "ok  " : "FAIL"} ${c.name}: ${c.detail}\n`);
  process.stderr.write(`sc11: ${summary.pass ? "PASS" : "FAIL"} after ${summary.elapsedHours} h, ${samples.length} samples\n`);
  return summary.pass;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().then(
    (pass) => process.exit(pass ? 0 : 1),
    (error) => {
      process.stderr.write(`sc11-soak: ${error.stack ?? error}\n`);
      process.exit(1);
    },
  );
}
