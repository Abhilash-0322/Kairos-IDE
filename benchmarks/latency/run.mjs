#!/usr/bin/env node
// R4 latency harness (KAI-117, M11 section 7.3; master plan §3 M11 R4 and §5.2).
// PROXY: every span is timed at a KSP client in this process with
// performance.now() (monotonic), below the renderer and 60 Hz paint, so a
// result carries labels.disposition "proxy" and can never satisfy a §5.2 gate.
//
// It starts a private PTY host (with the production terminal model) and
// kairosd on a temporary support root, creates N sessions at 200x50, and
// measures four spans with a correlation ID per sample:
//   input_to_echo        terminal.input of a unique marker -> first output frame completing it (focused zsh)
//   event_to_display     task.update response (receipt) on client A -> matching `event` frame on client W
//   reconnect_to_usable  W's socket destroyed -> new connection, hello, session.attach, snapshot installed in a
//                        headless terminal, and lease.acquire answered
//   snapshot_install     terminal.snapshot request -> every chunk received and installed by ClientBinding
// while the other N-1 sessions print one ~190-column SGR line every 20 ms.
//
// Usage: node benchmarks/latency/run.mjs --sessions 1|10|30 [--samples N] [--warmup N] [--batches 10]
//          [--out <file> | --commit-result] [--lane local] [--load-lines-per-sec 50] [--sample-timeout-ms 10000]
//          [--event-gap-ms 1000]
// Host binary: KAIROS_PTY_BIN, else target/release/kairos-pty; the harness runs a private copy.
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { REPO_ROOT, RESULTS_DIR, shuffle, startResult, writeResult } from "../budget/lib/common.mjs";
import { WORKLOADS } from "../../conformance/terminal/bench/workloads.mjs";
import { ksp } from "../../packages/ksp/dist/index.js";
import { createClientBinding } from "../../packages/terminal-state/dist/client-binding.js";
import { createEngineTerminal } from "../../packages/terminal-state/dist/testing.js";
import {
  METRICS,
  MarkerWatch,
  assembleResult,
  committedResultPath,
  correlationId,
  echoMarker,
  formatSummary,
  newRunId,
  parseLatencyArgs,
  splitBatches,
  uuidv7,
} from "./lib.mjs";
import { preflight, startStack } from "./stack.mjs";

const COLS = 200;
const ROWS = 50;
const SCROLLBACK = 2_000;
const VISIBLE_PANES = 4;
const FOCUSED_ARGV = ["/bin/zsh", "-f", "-i"];
const KILL_LINE = "\x15"; // ^U in zsh's emacs keymap: clears the typed marker.
const SNAPSHOT_MAX_BYTES = 8_388_608;

/** One `zsh -f` per load session: a ~190-column SGR line every `period` hundredths of a second, no fork per line. */
export function loadArgv(linesPerSec) {
  const period = Math.max(1, Math.round(100 / linesPerSec));
  const script = [
    "zmodload zsh/zselect",
    "pad=${(l:180::kairos agent build test session :)}",
    "i=0",
    `while :; do printf '\\e[38;5;%dm%06d\\e[0m %s\\e[1;32m ok\\e[0m\\n' $((244 + i % 8)) $i "$pad"; ((i++)); zselect -t ${period}; done`,
  ].join("; ");
  return { argv: ["/bin/zsh", "-f", "-c", script], period };
}

class VoidRun extends Error {}

/** One KSP connection with per-frame dispatch, output acknowledgment, and snapshot chunk collection. */
class Conn {
  static async open(stack, { name, role, capabilities }) {
    const conn = new Conn();
    conn.client = await ksp.KspClient.connect(stack.kspPath, {
      strict: false,
      timeoutMs: 30_000,
      onBinary: (frame) => conn.onBinary(frame),
      onEvent: (event) => conn.onEvent(event),
    });
    const hello = await conn.client.hello({ token: stack.token, role, capabilities, client: { name, version: "1" } });
    if (!hello.ok) {
      conn.client.close();
      throw new Error(`hello as ${role} refused: ${hello.error.code} ${hello.error.message}`);
    }
    return conn;
  }

  constructor() {
    this.views = new Map(); // session_id -> view_id, for terminal.ack
    this.outputListeners = new Set();
    this.eventListeners = new Set();
    this.collector = null;
    this.resyncs = 0;
    this.outputBytes = 0;
    this.inputSeq = 0;
    this.leaseGen = null;
  }

  onBinary(frame) {
    const now = performance.now();
    if (frame.binType === ksp.BIN.output) {
      this.outputBytes += frame.payload.length;
      for (const listener of this.outputListeners) listener(frame, now);
      const view = this.views.get(frame.sessionId);
      if (view) {
        this.client.event("terminal.ack", { session_id: frame.sessionId, runtime_epoch: frame.runtimeEpoch, view_id: view, through_seq: frame.position });
      }
    } else if (frame.binType === ksp.BIN.snapshot_chunk && this.collector?.session === frame.sessionId) {
      this.collector.push(frame);
    }
  }

  onEvent(event) {
    const now = performance.now();
    if (event.type === "terminal.resync") this.resyncs += 1;
    for (const listener of this.eventListeners) listener(event, now);
  }

  async request(type, body, options) {
    const res = await this.client.request(type, body, options);
    if (!res.ok) throw new Error(`${type} -> ${res.error.code}: ${res.error.message}`);
    return res.body;
  }

  /** Resolves with the time of the first output frame (for `session_id`) after which the marker is complete. */
  watchMarker(sessionId, marker, timeoutMs) {
    const watch = new MarkerWatch(marker);
    let listener;
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.outputListeners.delete(listener);
        reject(new VoidRun(`no echo of ${marker} within ${timeoutMs} ms`));
      }, timeoutMs);
      listener = (frame, now) => {
        if (frame.sessionId === sessionId && watch.push(frame.payload)) {
          clearTimeout(timer);
          this.outputListeners.delete(listener);
          resolve(now);
        }
      };
      this.outputListeners.add(listener);
    });
    return done;
  }

  watchEvent(match, timeoutMs, what) {
    let listener;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.eventListeners.delete(listener);
        reject(new VoidRun(`no ${what} within ${timeoutMs} ms`));
      }, timeoutMs);
      listener = (event, now) => {
        if (match(event)) {
          clearTimeout(timer);
          this.eventListeners.delete(listener);
          resolve({ event, now });
        }
      };
      this.eventListeners.add(listener);
    });
  }

  /**
   * Sends a request that answers with SnapshotMeta (session.attach in snapshot mode, or
   * terminal.snapshot) and collects its chunks, which may arrive before or after the response.
   */
  async snapshot(sessionId, send, timeoutMs) {
    const frames = [];
    let wanted = Infinity;
    let wake = null;
    this.collector = {
      session: sessionId,
      push: (frame) => {
        frames.push(frame);
        if (frames.length >= wanted && wake) wake();
      },
    };
    try {
      const body = await send();
      const meta = body.snapshot;
      if (!meta) throw new Error(`no snapshot in ${JSON.stringify(body).slice(0, 200)}`);
      wanted = meta.chunks;
      if (frames.length < wanted) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new VoidRun(`snapshot ${meta.snapshot_id}: ${frames.length} of ${meta.chunks} chunks in ${timeoutMs} ms`)), timeoutMs);
          wake = () => (clearTimeout(timer), resolve());
        });
      }
      frames.sort((a, b) => a.position - b.position);
      const payload = Buffer.concat(frames.slice(0, meta.chunks).map((f) => f.payload));
      return { body, snapshot: { meta, payload } };
    } finally {
      this.collector = null;
    }
  }

  close() {
    this.client.close();
  }
}

/** A headless terminal (the model's own engine configuration) and its ClientBinding. */
function freshView(meta) {
  const terminal = createEngineTerminal({ cols: meta.cols, rows: meta.rows, scrollback: SCROLLBACK });
  return { terminal, binding: createClientBinding(terminal) };
}

function disposeView(view) {
  view?.binding.dispose();
  view?.terminal.dispose?.();
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseLatencyArgs(argv);
  process.env.KAIROS_LANE = options.lane;
  const { source, problems } = preflight();
  if (problems.length) throw new Error(`cannot start:\n  ${problems.join("\n  ")}`);
  const runId = newRunId();
  const log = (line) => console.error(`[latency s${options.sessions}] ${line}`);
  const startedAt = performance.now();
  let stack = null;
  const conns = [];
  const cleanup = async () => {
    for (const conn of conns) {
      try {
        conn.close();
      } catch {}
    }
    if (stack) await stack.stop();
  };
  const onSignal = (signal) => {
    log(`${signal}: cleaning up`);
    void cleanup().finally(() => process.exit(1));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    stack = await startStack({ source, log });
    const timeoutMs = options.sampleTimeoutMs;
    // Client A: the mutating client (a CLI) and the session watchdog (event.push).
    const mutator = await Conn.open(stack, { name: "kairos-latency-mutator", role: "cli", capabilities: ["event.push"] });
    conns.push(mutator);
    const project = await mutator.request("project.create", { command_id: uuidv7(), name: `Latency ${runId}` });
    const task = await mutator.request("task.create", { command_id: uuidv7(), project_id: project.project_id, title: `Latency ${runId}` });
    let revision = task.revision;
    const taskId = task.task_id;

    // Sessions: the focused zsh, then N-1 load sessions (Phase 0 argv form of session.create).
    const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: stack.home, TERM: "xterm-256color", LANG: "en_US.UTF-8" };
    const load = loadArgv(options.loadLinesPerSec);
    const create = async (argvFor, label) => {
      const body = await mutator.request("session.create", { command_id: uuidv7(), argv: argvFor, cwd: stack.home, env, cols: COLS, rows: ROWS, task_id: `latency-${runId}`, agent_id: label, resume_argv: null });
      return { session_id: body.session_id, runtime_epoch: body.runtime_epoch };
    };
    const focused = await create(FOCUSED_ARGV, "focused");
    const loads = [];
    for (let i = 1; i < options.sessions; i += 1) loads.push(await create(load.argv, `load-${i}`));
    const ours = new Set([focused, ...loads].map((k) => k.session_id));
    const dead = [];
    mutator.eventListeners.add((event) => {
      if (event.type === "session.state" && ours.has(event.body.session_id) && !["starting", "running"].includes(event.body.state)) dead.push(`${event.body.session_id} ${event.body.state}`);
    });
    const assertAlive = () => {
      if (dead.length) throw new VoidRun(`a session left running mid-run: ${dead.join(", ")}`);
      if (!stack.alive()) throw new VoidRun("the PTY host or kairosd exited mid-run");
    };
    log(`${options.sessions} sessions created (focused ${focused.session_id})`);

    // Client W: the window. It shows four panes (focused plus three load sessions), holds the
    // focused lease, and is the event subscriber that "displays" committed events.
    const visible = [focused, ...loads.slice(0, VISIBLE_PANES - 1)];
    let lastCursor = null;
    const openWindow = async () => {
      const conn = await Conn.open(stack, { name: "kairos-latency-window", role: "desktop", capabilities: ["terminal.stream", "event.push"] });
      conns.push(conn);
      return conn;
    };
    const attachRest = async (conn) => {
      for (const key of visible.slice(1)) {
        const view = `pane-${key.session_id.slice(0, 8)}`;
        conn.views.set(key.session_id, view);
        await conn.request("session.attach", { ...key, after_seq: null, view_id: view });
      }
      const sub = await conn.request("event.subscribe", { after: lastCursor, types: ["task.updated"] });
      lastCursor = sub.cursor;
      conn.eventListeners.add((event) => {
        if (event.type === "event") lastCursor = event.body.cursor;
      });
    };
    const windows = [];
    let window = await openWindow();
    windows.push(window);
    const focusView = "pane-focused";
    window.views.set(focused.session_id, focusView);
    await window.request("session.attach", { ...focused, after_seq: null, view_id: focusView });
    window.leaseGen = (await window.request("lease.acquire", { ...focused, view_id: focusView, takeover: false })).lease_gen;
    await attachRest(window);
    const type = (conn, text) => conn.client.input(focused, ++conn.inputSeq, conn.leaseGen, text);
    const runShell = async (command, what, ms) => {
      const tag = `${runId}${Math.random().toString(36).slice(2, 8)}`;
      const seen = window.watchMarker(focused.session_id, `RDY42${tag}`, ms);
      type(window, `${command}echo RDY$((6*7))${tag}\r`);
      await seen.catch((error) => {
        throw new VoidRun(`${what}: ${error.message}`);
      });
    };
    await runShell("", "the focused shell never answered", 20_000);
    // Representative scrollback for snapshot and reconnect: the KAI-019 colored-log workload
    // (200 columns, 2,050 lines), printed once by the focused shell.
    const prefill = join(stack.root, "colored-log.txt");
    writeFileSync(prefill, Buffer.concat(WORKLOADS["colored-log"]().map((e) => Buffer.from(e.bytes))));
    await runShell(`cat ${prefill}; `, "prefill", 60_000);
    log(`prefilled the focused pane; load: ${loads.length} sessions, one line per ${load.period * 10} ms each`);

    let inputIndex = 0;
    let snapView = null;
    let snapBytes = 0;
    const extra = { requestToEvent: [] };
    const samplers = {
      async input_to_echo() {
        const marker = echoMarker(runId, inputIndex++);
        const seen = window.watchMarker(focused.session_id, marker, timeoutMs);
        const t0 = performance.now();
        type(window, marker);
        const t1 = await seen;
        type(window, KILL_LINE);
        await sleep(10 + Math.random() * 20); // Let the redraw land; jitter avoids locking to the 20 ms load period.
        return t1 - t0;
      },
      async event_to_display(corr) {
        // A uniform idle gap puts each commit at a random phase of any periodic delivery
        // (kairosd's event hub polls every 1,000 ms), so back-to-back samples cannot phase-lock to it.
        await sleep(Math.random() * options.eventGapMs);
        const title = `lat ${corr}`;
        const shown = window.watchEvent((e) => e.type === "event" && e.body.type === "task.updated" && e.body.aggregate_id === taskId && e.body.payload?.changed?.title === title, timeoutMs, `event for ${corr}`);
        const tSend = performance.now();
        const body = await mutator.request("task.update", { command_id: uuidv7(), task_id: taskId, expected_revision: revision, title });
        const tCommit = performance.now(); // A holds the response carrying the committed receipt.
        if (body.receipt?.replayed !== false) throw new Error(`task.update receipt not fresh: ${JSON.stringify(body.receipt)}`);
        revision = body.task.revision;
        const { now } = await shown;
        extra.requestToEvent.push(now - tSend);
        return now - tCommit;
      },
      async reconnect_to_usable(corr) {
        const t0 = performance.now();
        window.close(); // The UI dies: its socket closes, its lease ends.
        window = await openWindow();
        windows.push(window);
        window.views.set(focused.session_id, focusView);
        const view = freshView({ cols: COLS, rows: ROWS });
        try {
          const { body, snapshot } = await window.snapshot(focused.session_id, () => window.request("session.attach", { ...focused, after_seq: null, view_id: focusView }, { id: corr }), timeoutMs);
          if (body.mode !== "snapshot") throw new Error(`attach answered mode ${body.mode}, not snapshot`);
          const lease = window.request("lease.acquire", { ...focused, view_id: focusView, takeover: true });
          if (view.terminal.cols !== snapshot.meta.cols || view.terminal.rows !== snapshot.meta.rows) view.terminal.resize(snapshot.meta.cols, snapshot.meta.rows);
          await view.binding.install(snapshot, { cols: snapshot.meta.cols, rows: snapshot.meta.rows });
          window.leaseGen = (await lease).lease_gen;
          const t1 = performance.now();
          await attachRest(window); // Remaining views come back progressively; not timed.
          return t1 - t0;
        } finally {
          disposeView(view);
        }
      },
      async snapshot_install(corr) {
        const t0 = performance.now();
        const { snapshot } = await window.snapshot(focused.session_id, () => window.request("terminal.snapshot", { ...focused, max_bytes: SNAPSHOT_MAX_BYTES }, { id: corr }), timeoutMs);
        if (!snapView || snapView.terminal.cols !== snapshot.meta.cols || snapView.terminal.rows !== snapshot.meta.rows) {
          disposeView(snapView);
          snapView = freshView(snapshot.meta);
        }
        await snapView.binding.install(snapshot, { cols: snapshot.meta.cols, rows: snapshot.meta.rows });
        const t1 = performance.now();
        snapBytes = snapshot.meta.bytes;
        return t1 - t0;
      },
    };
    const counters = Object.fromEntries(METRICS.map((m) => [m, 0]));
    const take = async (metric) => {
      assertAlive();
      const corr = correlationId(runId, metric, counters[metric]++);
      const value = await samplers[metric](corr);
      assertAlive();
      return value;
    };

    log(`warm-up: ${options.warmup} per metric (discarded)`);
    for (const metric of METRICS) for (let i = 0; i < options.warmup; i += 1) await take(metric);
    extra.requestToEvent.length = 0;
    const samples = Object.fromEntries(METRICS.map((m) => [m, []]));
    const measureStart = performance.now();
    const windowBytesBefore = windows.reduce((sum, w) => sum + w.outputBytes, 0);
    const plan = Object.fromEntries(METRICS.map((m) => [m, splitBatches(Array.from({ length: options.samples[m] }, (_, i) => i), options.batches)]));
    const batchCount = Math.max(...METRICS.map((m) => plan[m].length));
    for (let b = 0; b < batchCount; b += 1) {
      for (const metric of shuffle(METRICS)) {
        for (const _ of plan[metric][b] ?? []) samples[metric].push(await take(metric));
      }
      log(`batch ${b + 1}/${batchCount} done (${((performance.now() - startedAt) / 1000).toFixed(0)} s)`);
    }
    // Every session must still be running, and the host must still hold all of them.
    const listed = await mutator.request("session.list", {});
    const running = new Set(listed.sessions.filter((s) => s.state === "running").map((s) => s.session_id));
    const missing = [...ours].filter((id) => !running.has(id));
    if (missing.length) throw new VoidRun(`sessions not running at the end: ${missing.join(", ")}`);
    assertAlive();

    const windowBytes = windows.reduce((sum, w) => sum + w.outputBytes, 0) - windowBytesBefore;
    const measuredSec = (performance.now() - measureStart) / 1000;
    const base = startResult("latency");
    const proxyNote = "Timed at a KSP client in the harness process (performance.now(), monotonic), below the renderer and 60 Hz paint; renderer tracing is not in this harness (M11 section 7.3)";
    const result = assembleResult(base, {
      sessions: options.sessions,
      batches: options.batches,
      metrics: {
        input_to_echo: {
          samples: samples.input_to_echo,
          labels: {
            row: "Focused input during output load",
            gate: "p95 input-to-visible-echo < 50 ms",
            method: "start: KspClient.input() writes one terminal.input frame holding a unique marker (correlation ID) to the focused zsh; stop: arrival at the window client of the output frame after which the focused session's output, ANSI-stripped, contains the marker. ^U clears the line between samples",
            correlation: `marker kq<runId>x<base36 index>z; run ${runId}`,
          },
        },
        event_to_display: {
          samples: samples.event_to_display,
          labels: {
            row: "Attention/status",
            gate: "p95 committed-event-to-client-display < 300 ms",
            method: "start (commit point): client A (cli) receives the task.update response carrying its fresh receipt (receipt.replayed false); stop: the window client W, a second connection subscribed with event.subscribe types [task.updated], receives the event frame whose payload.changed.title carries the correlation ID. Both clients run in this process on one monotonic clock; a negative sample means the event beat the response",
            correlation: `task title "lat <correlation ID>"; run ${runId}`,
            eventGapMs: `uniform idle gap in [0, ${options.eventGapMs}) before each sample, untimed`,
            requestToEventP50: String(extra.requestToEvent.length ? [...extra.requestToEvent].sort((a, b) => a - b)[Math.ceil(0.5 * extra.requestToEvent.length) - 1].toFixed(3) : "n/a"),
          },
        },
        reconnect_to_usable: {
          samples: samples.reconnect_to_usable,
          labels: {
            row: "Reconnect after UI kill",
            gate: "Focused pane usable < 1 s; remaining views progressive",
            method: "start: the window client's socket is destroyed (UI kill; its lease ends); stop: a new connection has done hello, session.attach (after_seq null, snapshot mode) of the focused session, received every snapshot chunk, installed it with ClientBinding into a fresh headless terminal, and had lease.acquire (takeover true) answered. The other three visible panes and the event subscription are restored after the stop, untimed",
            correlation: `session.attach request id = correlation ID; run ${runId}`,
          },
        },
        snapshot_install: {
          samples: samples.snapshot_install,
          labels: {
            row: "Snapshot install (R4)",
            gate: "none in §5.2; reported for R4",
            method: "start: terminal.snapshot (max_bytes 8 MiB) sent on the window client for the focused session; stop: every snapshot_chunk received and ClientBinding.install resolved (sha256 checked, payload parsed) into a reused headless terminal",
            correlation: `terminal.snapshot request id = correlation ID; run ${runId}`,
            snapshotBytes: String(snapBytes),
          },
        },
      },
      labels: {
        row: "R4 latency report",
        proxyNote,
        method: "performance.now() in one Node process for every client; one correlation ID per sample; warm-up samples discarded; batches interleave the four metrics in shuffled order",
        runId,
        warmupPerMetric: String(options.warmup),
        samplesPerMetric: METRICS.map((m) => `${m}=${options.samples[m]}`).join(","),
        paneSize: `${COLS}x${ROWS}`,
        visiblePanes: String(Math.min(VISIBLE_PANES, options.sessions)),
        focusedArgv: FOCUSED_ARGV.join(" "),
        focusedPrefill: "conformance/terminal/bench/workloads.mjs colored-log (200 columns, 2,050 lines), printed once by the focused shell",
        load: options.sessions > 1 ? `${loads.length} zsh -f sessions, each printing one ~190-column SGR line every ${load.period * 10} ms (zselect), unattached except ${Math.min(VISIBLE_PANES, options.sessions) - 1} visible panes that the window acknowledges` : "none (1 session)",
        hostBinarySource: stack.hostInfo.source,
        hostBinarySha256: stack.hostInfo.sha256,
        model: "process (services/kairos-term/main.mjs)",
        kairosd: "services/kairosd/dist/main.js, adopted the private host; KAIROS_KSP_STRICT unset",
        taskPolicy: process.env.KAIROS_CI_BACKGROUND === "1" ? "background (taskpolicy -b, via pnpm run heavy)" : "default",
        windowResyncs: String(windows.reduce((sum, w) => sum + w.resyncs, 0)),
        windowOutputBytesPerSec: (windowBytes / measuredSec).toFixed(0),
        treeDirty: gitDirty() ? "true" : "false",
        durationSec: ((performance.now() - startedAt) / 1000).toFixed(1),
      },
    });
    let path;
    if (options.commitResult) {
      path = writeResult(result, committedResultPath(RESULTS_DIR, result, options.sessions));
    } else {
      const out = options.out || join(tmpdir(), "kairos-latency", `${result.recordedAt.slice(0, 19).replaceAll(":", "")}-s${options.sessions}-${runId}.json`);
      mkdirSync(dirname(out), { recursive: true });
      path = writeResult(result, out);
    }
    console.log(formatSummary(result));
    console.log(path);
    return path;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    await cleanup();
  }
}

function gitDirty() {
  try {
    return execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: REPO_ROOT, encoding: "utf8" }).trim() !== "";
  } catch {
    return true;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    () => process.exit(0),
    (error) => {
      console.error(error instanceof VoidRun ? `VOID: ${error.message}` : error instanceof Error ? (error.stack ?? error.message) : error);
      process.exit(1);
    },
  );
}
