#!/usr/bin/env node
// SC3 under launchd (KAI-010): "Across 100 coordinator kills under flood, no
// agent dies and no session is duplicated. Within D1's declared outage bound,
// the reconstructed stream matches the produced output with zero gap markers.
// Beyond that bound, an explicit gap marker states what was lost."
//
// D1's bound for the raw stream is the host ring (M2 section 10): 2 MiB per
// session. Two sessions run side by side, both the heartbeat workload, whose
// output lines name a counter and a line number so a stream can be checked:
// - `paced`: 64 KiB every 100 ms (640 KiB/s). Each outage stays far inside
//   the ring, so its stream must reconstruct exactly: every line in order,
//   with no marker.
// - `flood`: as fast as the PTY drains. An outage overruns the ring, so loss
//   is expected, and every loss must be explicit: an attach answered
//   E_SEQ_EXPIRED, or a terminal.resync naming the lost range. A silent hole
//   in the sequence numbers fails.
// Each kill is `launchctl kill SIGKILL` on kairosd's unit. M1 section 5.4
// faults kairosd at 5 unclean starts in 10 minutes, so launchd's KeepAlive
// cannot carry 100 kills (a first run stopped at kill 5, as section 5.4
// requires). This harness therefore turns KeepAlive off for kairosd's unit,
// clears <support>/run/kairosd.crash-count after each kill, and kickstarts
// kairosd itself. SC3 is about the data path across coordinator deaths;
// launchd's relaunch is covered by the kill matrix's coordinator-kill rows, and
// the crash-loop bound by its --crash-loop row. The client reconnects and
// reattaches each session after the last sequence number it received.
//
// The dwell between kills is 5.5 s, so launchd's 5 s ThrottleInterval never
// delays the relaunch and each outage stays short.
//
// Usage: node conformance/survival/sc3-flood.mjs --out <dir> [--kills 100] [--dwell-ms 5500]
//          [--host-bin <kairos-pty>] [--max-minutes 55]
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { connect, encodeControl, helloBody, readToken, waitForReady } from "./client/ksp-client.mjs";
import { ServicePair, TEST_LABEL_ROOT, agentsOf, bootout, stageKairosd, testUnits } from "./launchd.mjs";
import { workloadArgv } from "./stub-host.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const repo = join(here, "..", "..");
const PREFIX = `${TEST_LABEL_ROOT}sc3`;
const RING_BYTES = 2_097_152; // M2 section 4.4 ring_bytes, the D1 raw-stream bound.
const PACED_BYTES_PER_S = 65_536 * 10;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

/**
 * Follows one session's stream. `seq` must rise by exactly 1 per output frame
 * unless a marker (explicit loss) came first. For a checked stream, every line
 * must be the heartbeat line after the previous one.
 */
export class StreamCheck {
  constructor(name, { lines }) {
    this.name = name;
    this.checkLines = lines;
    this.lastSeq = null;
    this.partial = "";
    this.expect = null; // [counter, line] of the next line, once known
    this.markers = [];
    this.silentGaps = [];
    this.lineErrors = [];
    this.frames = 0;
    this.bytes = 0;
    this.lines = 0;
  }

  /** An explicit loss: the next frame and line start a new baseline. */
  mark(kind, detail) {
    this.markers.push({ kind, ...detail, at: Date.now() });
    this.partial = "";
    this.expect = null;
    this.lastSeq = null;
  }

  frame(position, payload) {
    if (this.lastSeq !== null && position !== this.lastSeq + 1) {
      if (position <= this.lastSeq) return; // A replayed frame we already hold.
      this.silentGaps.push({ after: this.lastSeq, got: position });
      this.partial = "";
      this.expect = null;
    }
    this.lastSeq = position;
    this.frames += 1;
    this.bytes += payload.length;
    if (!this.checkLines) return;
    const text = this.partial + payload.toString("latin1");
    const parts = text.split("\n");
    this.partial = parts.pop();
    for (const raw of parts) {
      const line = raw.replaceAll("\r", "");
      const m = /^hb (\d{8}) (\d{5}) x+$/.exec(line);
      if (!m) {
        if (this.expect !== null && this.lineErrors.length < 20) this.lineErrors.push({ seq: position, line: line.slice(0, 40) });
        continue; // Before the first full line of a baseline, a fragment is expected.
      }
      const at = [Number(m[1]), Number(m[2])];
      if (this.expect !== null && (at[0] !== this.expect[0] || at[1] !== this.expect[1]) && this.lineErrors.length < 20) {
        this.lineErrors.push({ seq: position, expected: this.expect, got: at });
      }
      this.expect = at[1] === 511 ? [at[0] + 1, 0] : [at[0], at[1] + 1];
      this.lines += 1;
    }
  }
}

const cli = () => parseArgs({
  options: {
    out: { type: "string" },
    kills: { type: "string", default: "100" },
    "dwell-ms": { type: "string", default: "5500" },
    "host-bin": { type: "string", default: join(repo, "target", "release", "kairos-pty") },
    "max-minutes": { type: "string", default: "55" },
  },
});

async function run() {
  const { values } = cli();
  if (!values.out) throw new Error("usage: sc3-flood.mjs --out <dir> [--kills 100] [--dwell-ms 5500] [--host-bin <kairos-pty>] [--max-minutes 55]");
  mkdirSync(values.out, { recursive: true });
  const kills = Number(values.kills);
  const dwellMs = Number(values["dwell-ms"]);
  const stale = bootout(testUnits(PREFIX));
  if (stale.length) throw new Error(`stale test units would not boot out: ${stale.join(", ")}`);

  const dir = realpathSync(mkdtempSync(join(tmpdir(), "sc3-")));
  const pair = new ServicePair({ root: dir, prefix: PREFIX, tag: String(process.pid), hostBin: values["host-bin"], kairosdMain: stageKairosd(repo, join(dir, "kairosd")), kairosdKeepAlive: false });
  const cleanup = () => {
    pair.uninstall();
    const stray = spawnSync("pgrep", ["-f", dir], { encoding: "utf8" }).stdout.trim();
    for (const pid of stray ? stray.split("\n") : []) spawnSync("kill", ["-9", pid]);
    rmSync(dir, { recursive: true, force: true });
  };
  process.on("exit", cleanup);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => process.exit(130));
  setTimeout(() => {
    process.stderr.write(`sc3-flood: timed out after ${values["max-minutes"]} min\n`);
    process.exit(124);
  }, Number(values["max-minutes"]) * 60_000).unref();

  pair.install();
  const kspPath = join(pair.support, "run", "ksp.sock");
  const ready = async (deadlineMs) => {
    const started = Date.now();
    for (;;) {
      try {
        const r = await waitForReady(kspPath, readToken(pair.support), { deadlineMs: 1_000 });
        r.client.close();
        return r.hello.body.daemon_epoch;
      } catch (error) {
        if (Date.now() - started > deadlineMs) throw error;
        await sleep(50);
      }
    }
  };
  await ready(30_000);

  // Two heartbeat agents. Their scripts run from the temp root (launchd jobs cannot read ~/Documents).
  const sessions = {};
  const setup = await connect(kspPath, { timeoutMs: 10_000 });
  await setup.request("hello", helloBody(readToken(pair.support)));
  for (const [name, interval] of [["paced", 100], ["flood", 0]]) {
    const work = join(dir, name);
    mkdirSync(work);
    copyFileSync(join(here, "heartbeat.mjs"), join(work, "heartbeat.mjs"));
    const argv = workloadArgv("heartbeat", work);
    argv[1] = join(work, "heartbeat.mjs");
    argv[argv.indexOf("--interval-ms") + 1] = String(interval);
    const res = await setup.request("session.create", { command_id: `sc3-${name}`, argv, cwd: work, env: { PATH: "/usr/bin:/bin", TERM: "xterm-256color", HOME: work }, cols: 200, rows: 50, task_id: "KAI-010", agent_id: `sc3-${name}`, resume_argv: null });
    if (!res.ok) throw new Error(`session.create ${name}: ${res.error.code} ${res.error.message}`);
    sessions[name] = { name, work, key: { session_id: res.body.session_id, runtime_epoch: res.body.runtime_epoch }, check: new StreamCheck(name, { lines: name === "paced" }) };
  }
  setup.close();
  const hostPid = await (async () => {
    for (let i = 0; i < 100; i += 1) {
      const pid = pair.pid("host");
      if (pid) return pid;
      await sleep(50);
    }
    throw new Error("no host job PID");
  })();
  await sleep(500);
  const agents = agentsOf(hostPid);
  if (agents.length !== 2) throw new Error(`expected 2 agents under the host, found ${agents.length}`);
  const byHexId = new Map(Object.values(sessions).map((s) => [s.key.session_id.replaceAll("-", ""), s]));

  // The viewer: reconnects after each kill and reattaches each session after its last sequence number.
  let client = null;
  let eventIndex = 0;
  const attach = async (c, s) => {
    const after = s.check.lastSeq;
    const res = await c.request("session.attach", { ...s.key, after_seq: after, view_id: `sc3-${s.name}` });
    if (res.ok) return { mode: res.body.mode, after };
    if (res.error.code === "E_SEQ_EXPIRED") {
      // Explicit loss beyond the ring: state it, then follow from the live tail.
      s.check.mark("E_SEQ_EXPIRED", { after_seq: after, details: res.error.details ?? null });
      const tail = await c.request("session.attach", { ...s.key, after_seq: null, view_id: `sc3-${s.name}` });
      if (!tail.ok) throw new Error(`attach ${s.name} at the tail: ${tail.error.code}`);
      return { mode: "tail after E_SEQ_EXPIRED", after };
    }
    throw new Error(`attach ${s.name}: ${res.error.code} ${res.error.message}`);
  };
  const open = async () => {
    const c = await connect(kspPath, {
      timeoutMs: 10_000,
      onBinary: (b) => {
        if (b.bin_type !== 0x01) return;
        const s = byHexId.get(b.session_id);
        if (!s) return;
        s.check.frame(b.position, b.payload);
        // M1 section 8: acknowledge as consumed, so client_window never trips on a viewer that keeps up.
        c.writeRaw(encodeControl({ v: 1, kind: "evt", type: "terminal.ack", body: { ...s.key, view_id: `sc3-${s.name}`, through_seq: b.position } }));
      },
    });
    const hello = await c.request("hello", helloBody(readToken(pair.support), { capabilities: ["terminal.stream"], client: { name: "sc3-flood", version: "0.0.0" } }));
    if (!hello.ok) throw new Error(`hello: ${hello.error.code}`);
    eventIndex = 0;
    return c;
  };
  // terminal.resync is also explicit loss: kairosd dropped the view, so attach again at the tail.
  const watchEvents = setInterval(() => {
    if (!client) return;
    for (; eventIndex < client.events.length; eventIndex += 1) {
      const e = client.events[eventIndex];
      if (e.type !== "terminal.resync") continue;
      const s = Object.values(sessions).find((x) => x.key.session_id === e.body.session_id);
      if (!s) continue;
      s.check.mark("terminal.resync", { lost_from_seq: e.body.lost_from_seq, lost_through_seq: e.body.lost_through_seq });
      const c = client;
      void c.request("session.attach", { ...s.key, after_seq: null, view_id: `sc3-${s.name}` }).catch(() => {});
    }
  }, 50);

  client = await open();
  for (const s of Object.values(sessions)) await attach(client, s);
  await sleep(dwellMs);

  const trials = [];
  for (let n = 1; n <= kills; n += 1) {
    const kairosdPid = pair.pid("kairosd");
    const before = Object.fromEntries(Object.values(sessions).map((s) => [s.name, { markers: s.check.markers.length, gaps: s.check.silentGaps.length }]));
    const killedAt = Date.now();
    pair.kill("kairosd", "SIGKILL");
    await client.closed;
    client = null;
    for (let i = 0; i < 100 && kairosdPid && alive(kairosdPid); i += 1) await sleep(10);
    rmSync(join(pair.support, "run", "kairosd.crash-count"), { force: true }); // See the header: M1 section 5.4.
    pair.kickstart("kairosd");
    const epoch = await ready(30_000);
    const relaunched = pair.pid("kairosd");
    client = await open();
    const listed = (await client.request("session.list")).body.sessions;
    const attaches = {};
    for (const s of Object.values(sessions)) attaches[s.name] = await attach(client, s);
    const outageMs = Date.now() - killedAt;
    await sleep(dwellMs);
    const trial = {
      n,
      outageMs,
      kairosd: { killed: kairosdPid, relaunched, epoch },
      sessionsListed: listed.length,
      duplicates: listed.length - new Set(listed.map((r) => `${r.session_id}/${r.runtime_epoch}`)).size,
      running: listed.filter((r) => r.state === "running").length,
      agentsAlive: agents.every(alive),
      hostSame: pair.pid("host") === hostPid,
      // Conservative: half the ring, because the ring also counts 48 bytes per event and output comes in 64 KiB bursts.
      pacedWithinBound: (outageMs / 1000) * PACED_BYTES_PER_S < RING_BYTES / 2,
      attaches,
      newMarkers: Object.fromEntries(Object.values(sessions).map((s) => [s.name, s.check.markers.length - before[s.name].markers])),
      newSilentGaps: Object.fromEntries(Object.values(sessions).map((s) => [s.name, s.check.silentGaps.length - before[s.name].gaps])),
    };
    trials.push(trial);
    process.stderr.write(`sc3: kill ${n}/${kills} outage ${outageMs} ms, markers paced ${trial.newMarkers.paced} flood ${trial.newMarkers.flood}, silent ${trial.newSilentGaps.paced + trial.newSilentGaps.flood}, agents ${trial.agentsAlive ? "alive" : "DEAD"}\n`);
    if (!trial.agentsAlive || trial.duplicates || !trial.hostSame) break; // Already failed; stop killing.
  }
  clearInterval(watchEvents);
  client?.close();

  const starts = Object.fromEntries(Object.values(sessions).map((s) => [s.name, (existsSync(join(s.work, "effects.log")) ? readFileSync(join(s.work, "effects.log"), "utf8") : "").split("\n").filter((l) => l.startsWith("start ")).length]));
  const paced = sessions.paced.check;
  const flood = sessions.flood.check;
  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
  check(`${kills} coordinator kills completed`, trials.length === kills, `${trials.length}`);
  check("no agent died", trials.every((t) => t.agentsAlive), JSON.stringify(trials.filter((t) => !t.agentsAlive).map((t) => t.n)));
  check("no session duplicated; both listed running after every kill", trials.every((t) => t.duplicates === 0 && t.sessionsListed === 2 && t.running === 2), JSON.stringify(trials.filter((t) => t.duplicates || t.sessionsListed !== 2 || t.running !== 2).map((t) => t.n)));
  check("the host job never changed", trials.every((t) => t.hostSame), "");
  check("each workload started exactly once (no replay)", starts.paced === 1 && starts.flood === 1, JSON.stringify(starts));
  const within = trials.filter((t) => t.pacedWithinBound);
  check("most outages are within the bound, so the zero-marker clause is exercised", within.length >= kills * 0.9, `${within.length}/${trials.length} within; max outage ${Math.max(...trials.map((t) => t.outageMs))} ms`);
  check("within the bound: zero paced markers on every such kill", within.every((t) => t.newMarkers.paced === 0), JSON.stringify(within.filter((t) => t.newMarkers.paced).map((t) => t.n)));
  check("the paced stream reconstructed exactly between markers: no silent gap, every line in order", paced.silentGaps.length === 0 && paced.lineErrors.length === 0, JSON.stringify({ markers: paced.markers.length, silent: paced.silentGaps.length, lineErrors: paced.lineErrors.slice(0, 3) }));
  check("beyond the bound: every flood loss was explicit, none silent", flood.silentGaps.length === 0, JSON.stringify({ markers: flood.markers.length, silent: flood.silentGaps.slice(0, 3) }));
  const pass = checks.every((c) => c.ok);
  const summary = {
    criterion: "SC3: 100 coordinator kills under flood; no agent dies, no duplicate; within the D1 bound zero gap markers; beyond it explicit markers only",
    services: { labels: pair.labels, kairosd: "launchd job without KeepAlive; the harness clears the M1 section 5.4 crash count and kickstarts it after each SIGKILL", host: "launchd job, Rust portable-pty" },
    pass,
    checks,
    streams: Object.fromEntries(Object.values(sessions).map((s) => [s.name, { frames: s.check.frames, bytes: s.check.bytes, lines: s.check.lines, markers: s.check.markers.length, markerKinds: [...new Set(s.check.markers.map((m) => m.kind))], silentGaps: s.check.silentGaps.length, lineErrors: s.check.lineErrors.length }])),
    starts,
    trials,
    evidence: "Busy-machine runs are functional only; outage times are not timing evidence.",
  };
  writeFileSync(join(values.out, "sc3-flood.summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  const { collectSystemInfo } = await import(pathToFileURL(join(repo, "benchmarks", "result-schema", "system-info.mjs")).href);
  const record = collectSystemInfo({ suite: "service-survival" });
  const outages = trials.map((t) => t.outageMs);
  const mean = outages.reduce((a, b) => a + b, 0) / Math.max(1, outages.length);
  record.variance = outages.length ? { method: "stddev", sampleCount: outages.length, value: Math.sqrt(outages.reduce((a, b) => a + (b - mean) ** 2, 0) / outages.length) } : { method: "none", sampleCount: 1, value: null };
  record.measurements = outages.length ? [{ name: "sc3_kill_to_reattached", unit: "ms", samples: outages, labels: { event: "coordinator-kill (launchctl kill SIGKILL)", workload: "heartbeat paced + flood", result: pass ? "PASS" : "FAIL" } }] : [];
  record.labels = { mode: "launchd", host: "rust", evidence: "service rows under test-label LaunchAgents; busy-machine timing is not evidence", criterion: "SC3" };
  writeFileSync(join(values.out, "sc3-flood.result.json"), `${JSON.stringify(record, null, 2)}\n`);
  process.stderr.write(`sc3: ${pass ? "PASS" : "FAIL"}; ${trials.length} kills; paced markers ${paced.markers.length}, flood markers ${flood.markers.length}, silent gaps ${paced.silentGaps.length + flood.silentGaps.length}\n`);
  return pass;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().then(
    (pass) => process.exit(pass ? 0 : 1),
    (error) => {
      process.stderr.write(`sc3-flood: ${error.stack ?? error}\n`);
      process.exit(1);
    },
  );
}
