#!/usr/bin/env node
// End-to-end output flood gate (KAI-062, outline 2.6; master plan section 5.2
// "Output flood": hard bounds hold, cancellation responsive, per-pane floods,
// slow and disconnected readers, zero silent parser data loss).
//
// Everything is real: a release kairos-pty under launchd with kairos-term as
// its terminal model (--model process), kairosd, and KSP clients on kairosd's
// socket (the throwaway pair from apps/desktop/test/live/throwaway-kairosd.mjs,
// test labels only; kairos-term runs from a staged runtime outside ~/Documents).
//
// Each flooding session runs a deterministic generator (gen.pl, written into
// the run's root): numbered lines with SGR colors, UTF-8 and wide characters,
// bold and underline, tabs, line erases, and varied lengths that wrap at 200
// columns. The PTY is in raw mode (stty raw -echo), so the bytes the PTY host
// reads are exactly the generator's; the driver runs the same generator
// locally for the reference stream. All generators start together once every
// reader is attached. Three readers attach to every session at once:
//   fast          acks each frame as it arrives (as a write callback would);
//   slow          processes and acks at --slow-kibps, so kairosd's
//                 client_window drops it (terminal.resync) and it reattaches;
//   disconnected  closes its connection every --disconnect-every-ms for
//                 --disconnect-ms, then reattaches after its last seq (the
//                 ring's tail, or E_SEQ_EXPIRED / a snapshot when it lost more).
// Per reader and session, every output frame's seq must follow the last by
// exactly 1 unless an explicit marker came first (terminal.resync, which is
// also what a host stream.overrun becomes; an E_SEQ_EXPIRED attach; an attach
// answered with a snapshot instead of the tail). Every byte between markers
// must equal the reference stream at a position that only moves forward, so a
// dropped or altered byte inside a run of frames is caught, not only a seq
// hole. Each reader must reach the final head seq. At the end, each session's
// model (a fresh snapshot attach, installed into a headless terminal) must
// equal a reference terminal fed the whole generator stream, on every row the
// snapshot kept; a snapshot with fidelity "gap" counts as explicit model loss.
//
// Bounds, sampled every second during the flood (recorded, not gated: perf
// figures are targets, the maintainer 2026-11-18):
//   M3-C10  kairos-term RSS: <= 400 MiB at 30 sessions; marginal per session
//           <= 12 MiB (rise over the pre-flood baseline / sessions);
//   G4      host footprint (kairos-pty plus its session keepers): <= 200 MiB;
//   kairosd RSS, for information.
// M15-C2 (the renderer heap under a 30 MiB flood) needs the app; the UI-kill
// driver's --flood-mib phase records it (apps/desktop/test/live/m15-uikill-reconnect.mjs).
// Cancellation: one more session floods without end; mid-run it is ended with
// session.terminate (grace 1 s), timing the reply and its terminal.exit. The
// PTY is raw, so ^C is a byte, not an interrupt; terminate is the cancel path.
//
// Negative checks: --inject-drop frame makes the fast reader silently skip one
// output frame of session 1 (a seq hole with no marker), and --inject-drop
// bytes drops one byte from one frame (a hole inside a run of frames). Either
// must make the gate FAIL; the run then reports negative_check.detected.
//
// Heavy: one job through `pnpm run heavy`, after `pnpm run build`:
//   pnpm run heavy -- --label "KAI-062 flood-e2e" -- node conformance/terminal/flood-e2e.mjs \
//     --out <dir> [--sessions 1,30] [--mib-1 32] [--mib-30 8] [--host-bin <kairos-pty>] [--inject-drop frame|bytes]
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { ksp } from "@kairos/ksp";
import { createClientBinding } from "@kairos/terminal-state/client-binding";
import { captureState, compareStates, formatMismatches } from "./comparator.mjs";
import { probe as stateProbe, referenceTerminal, writeAsync } from "./harness.mjs";
import { jobPid } from "../survival/launchd.mjs";
import { hostFootprint, hostRows } from "../pty/lib/proc.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const MIB = 1_048_576;
const COLS = 200;
const ROWS = 50;
const BOUNDS = { m3_c10_rss_30_mib: 400, m3_c10_marginal_mib: 12, g4_host_mib: 200 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (line) => process.stderr.write(`flood-e2e: ${new Date().toTimeString().slice(0, 8)} ${line}\n`);
const git = (...a) => spawnSync("git", a, { cwd: repo, encoding: "utf8" });

// --- The generator -------------------------------------------------------------------
// Perl (macOS ships /usr/bin/perl), byte strings only. Its output depends only on
// (seed, bytes), so the driver's local run is the reference for the PTY's run.
export const GENERATOR = String.raw`use strict; use warnings;
my ($seed, $total) = @ARGV;
binmode STDOUT;
my @w = ("alpha", "beta ", "gamma", "delta", "kappa");
my ($buf, $sent, $i) = ("", 0, 0);
sub out { my ($s) = @_; my $off = 0; while ($off < length $s) { my $n = syswrite(STDOUT, $s, length($s) - $off, $off); die "write: $!" unless defined $n; $off += $n; } }
while ($sent + length($buf) < $total) {
  my $c = $i % 8;
  my $line = ($i % 101 == 0 ? "\e[2K" : "") . "\e[3" . $c . "m$seed " . sprintf("%09d", $i) . "\e[0m ";
  $line .= $w[$i % 5] x (1 + $i % 37);
  $line .= " \xc3\xa9\xe6\xbc\xa2\xe5\xad\x97" if $i % 7 == 0;
  $line .= " \e[1;4mB\e[22;24m" if $i % 11 == 0;
  $line .= "\tT" if $i % 13 == 0;
  $buf .= $line . "\r\n";
  $i++;
  if (length($buf) >= 65536) { out($buf); $sent += length $buf; $buf = ""; }
}
out($buf . "\r\nFLOOD-DONE $seed\r\n");
`;

export function referenceStream(genPath, seed, bytes) {
  const r = spawnSync("/usr/bin/perl", [genPath, seed, String(bytes)], { maxBuffer: bytes + 4 * MIB });
  if (r.status !== 0) throw new Error(`generator: ${r.stderr}`);
  return r.stdout;
}

// --- Stream verification ---------------------------------------------------------------
/**
 * One reader's view of one session. seq must rise by exactly 1 per frame unless
 * an explicit marker came first; the bytes of each run of frames must equal the
 * reference at a position that only moves forward.
 */
export class StreamVerifier {
  constructor(reference) {
    this.ref = reference;
    this.lastSeq = null;
    this.offset = null; // Where the next byte sits in the reference, once known.
    this.searchFrom = 0;
    this.pending = [];
    this.pendingBytes = 0;
    this.markers = [];
    this.silentGaps = [];
    this.doubled = 0;
    this.mismatches = [];
    this.frames = 0;
    this.verifiedBytes = 0;
    this.explicitBytes = 0; // Reference bytes skipped across markers.
    this.tail = Buffer.alloc(0); // The last bytes received, to see the generator's sentinel.
  }
  endsWith(text) { return this.tail.toString("latin1").endsWith(text); }
  /** The baseline after a snapshot attach: frames continue at seq + 1, at a reference position still unknown. */
  baseline(seq) {
    this.lastSeq = seq;
    if (seq === 0 && this.searchFrom === 0) this.offset = 0;
  }
  mark(kind, detail = {}) {
    this.flushPending(true);
    this.markers.push({ kind, ...detail, after_seq: this.lastSeq });
    if (this.offset !== null) this.searchFrom = this.offset;
    this.offset = null;
    this.pending = [];
    this.pendingBytes = 0;
  }
  frame(position, payload) {
    if (this.lastSeq !== null && position <= this.lastSeq) { this.doubled += 1; return; }
    if (this.lastSeq !== null && position !== this.lastSeq + 1) {
      this.silentGaps.push({ after: this.lastSeq, got: position });
      if (this.offset !== null) this.searchFrom = this.offset;
      this.offset = null;
      this.pending = [];
      this.pendingBytes = 0;
    }
    this.lastSeq = position;
    this.frames += 1;
    this.tail = Buffer.concat([this.tail, payload]).subarray(-64);
    this.consume(payload);
  }
  consume(bytes) {
    if (this.offset === null) {
      this.pending.push(bytes);
      this.pendingBytes += bytes.length;
      if (this.pendingBytes >= 256) this.flushPending(false);
      return;
    }
    const want = this.ref.subarray(this.offset, this.offset + bytes.length);
    if (!want.equals(bytes)) {
      let at = 0;
      while (at < bytes.length && at < want.length && bytes[at] === want[at]) at += 1;
      if (this.mismatches.length < 10) this.mismatches.push({ seq: this.lastSeq, ref_offset: this.offset + at, frame_bytes: bytes.length });
      // Find the run again from here, so one hole is one mismatch.
      this.searchFrom = this.offset;
      this.offset = null;
      this.pending = [bytes.subarray(at)];
      this.pendingBytes = bytes.length - at;
      return;
    }
    this.offset += bytes.length;
    this.verifiedBytes += bytes.length;
  }
  /** Locates a run that began at an unknown position: its first bytes in the reference, at or after the last known position. */
  flushPending(final) {
    if (this.offset !== null || this.pendingBytes === 0) return;
    const data = Buffer.concat(this.pending);
    if (data.length < 256 && !final) return;
    const needle = data.subarray(0, Math.min(256, data.length));
    const at = this.ref.indexOf(needle, this.searchFrom);
    this.pending = [];
    this.pendingBytes = 0;
    if (at < 0) {
      if (this.mismatches.length < 10) this.mismatches.push({ seq: this.lastSeq, unlocatable: data.length });
      return;
    }
    this.explicitBytes += at - this.searchFrom;
    this.offset = at;
    this.consume(data);
  }
  summary() {
    this.flushPending(true);
    return {
      frames: this.frames, last_seq: this.lastSeq, verified_bytes: this.verifiedBytes, explicit_gap_bytes: this.explicitBytes,
      end_offset: this.offset, reached_reference_end: this.offset === this.ref.length,
      markers: this.markers.length, marker_kinds: [...new Set(this.markers.map((m) => m.kind))],
      silent_gaps: this.silentGaps.length, silent_gap_detail: this.silentGaps.slice(0, 5),
      doubled: this.doubled, mismatches: this.mismatches.length, mismatch_detail: this.mismatches.slice(0, 5),
    };
  }
}

// --- Services --------------------------------------------------------------------------
const cli = () => parseArgs({
  options: {
    out: { type: "string" }, sessions: { type: "string", default: "1,30" }, "mib-1": { type: "string", default: "32" }, "mib-30": { type: "string", default: "8" },
    "host-bin": { type: "string" }, "inject-drop": { type: "string" }, "slow-kibps": { type: "string", default: "2048" },
    "disconnect-ms": { type: "string", default: "3000" }, "disconnect-every-ms": { type: "string", default: "4000" }, "max-minutes": { type: "string", default: "55" },
  },
});

function hostBinary(path) {
  if (path) return { path: resolve(path), source: "--host-bin" };
  if (process.env.KAIROS_PTY_BIN && existsSync(process.env.KAIROS_PTY_BIN)) return { path: resolve(process.env.KAIROS_PTY_BIN), source: "KAIROS_PTY_BIN" };
  const cache = join(homedir(), "Library", "Caches", "kairos", "kairos-pty-release");
  for (const dir of existsSync(cache) ? readdirSync(cache) : []) {
    const bin = join(cache, dir, "kairos-pty");
    if (!/^[0-9a-f]{7,40}$/.test(dir) || !existsSync(bin)) continue;
    if (git("cat-file", "-e", `${dir}^{commit}`).status !== 0) continue;
    if (git("diff", "--quiet", dir, "HEAD", "--", "services/kairos-pty/rust", "Cargo.toml", "Cargo.lock").status === 0) return { path: bin, source: `cache ${dir} (Rust sources match HEAD)` };
  }
  return null;
}
function rssKiB(pid) {
  if (!pid) return null;
  const v = Number(spawnSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());
  return Number.isFinite(v) && v > 0 ? v : null;
}
const toMiB = (kib) => (kib === null ? null : Math.round((kib / 1024) * 10) / 10);

class Daemon {
  constructor(support) { this.support = support; }
  token() { return readFileSync(join(this.support, "run", "ksp.token"), "utf8").trim(); }
  async client(name, handlers = {}, capabilities = ["terminal.stream"]) {
    const c = await ksp.KspClient.connect(join(this.support, "run", "ksp.sock"), { timeoutMs: 15_000, onEvent: () => {}, ...handlers });
    const hello = await c.hello({ token: this.token(), role: "desktop", capabilities, client: { name, version: "0" } });
    if (!hello.ok) { c.close(); throw new Error(`hello ${name}: ${hello.error.code}`); }
    return c;
  }
  async call(type, body) {
    const c = await this.client("kai-062-flood-ctl", {}, []);
    try { return await c.request(type, body); } finally { c.close(); }
  }
}

// --- Readers ---------------------------------------------------------------------------
class Reader {
  constructor({ name, daemon, sessions, refs, mode, slowBytesPerSecond, inject }) {
    Object.assign(this, { name, daemon, sessions, mode, slowBytesPerSecond, inject });
    this.verifiers = new Map(sessions.map((s) => [s.session_id, new StreamVerifier(refs.get(s.session_id))]));
    this.viewIds = new Map(sessions.map((s) => [s.session_id, randomUUID()]));
    this.client = null;
    this.queue = []; // slow mode: frames and markers waiting to be processed
    this.timer = null;
    this.reattaching = new Set();
    this.attachLog = { tail: 0, snapshot: 0, expired: 0 };
    this.disconnects = 0;
    this.closedOnPurpose = false;
    this.injected = null;
    this.extra = new Map(); // other sessions this reader follows without checking (the cancel session)
  }
  key(s) { return { session_id: s.session_id, runtime_epoch: s.runtime_epoch }; }
  async connect() {
    this.client = await this.daemon.client(`kai-062-flood-${this.name}`, {
      onBinary: (f) => this.onBinary(f),
      onEvent: (e) => this.onEvent(e),
    });
    const c = this.client;
    void c.closed.then(() => { if (this.client === c && !this.closedOnPurpose) this.lostAt = Date.now(); });
  }
  async attachAll() {
    for (const s of this.sessions) await this.attach(s);
  }
  async attach(s) {
    const v = this.verifiers.get(s.session_id);
    const after = v.lastSeq;
    let res = await this.client.request("session.attach", { ...this.key(s), after_seq: after, view_id: this.viewIds.get(s.session_id) });
    if (!res.ok && res.error.code === "E_SEQ_EXPIRED") {
      this.attachLog.expired += 1;
      v.mark("E_SEQ_EXPIRED", { details: res.error.details ?? null });
      res = await this.client.request("session.attach", { ...this.key(s), after_seq: null, view_id: this.viewIds.get(s.session_id) });
    }
    if (!res.ok) throw new Error(`${this.name} attach: ${res.error.code} ${res.error.message}`);
    (this.attachDetail ??= []).push({ after_seq: after, mode: res.body.mode, first_seq: res.body.first_seq ?? null, snapshot_seq: res.body.snapshot?.seq ?? null, at: Date.now() });
    if (this.attachDetail.length > 12) this.attachDetail.shift();
    if (res.body.mode === "tail" && after !== null) {
      this.attachLog.tail += 1;
    } else {
      // A snapshot: the model holds everything through its seq. If that skips frames this reader never had, say so.
      this.attachLog.snapshot += 1;
      const seq = res.body.snapshot?.seq ?? null;
      if (seq === null) throw new Error(`${this.name}: attach answered ${res.body.mode} without a snapshot`);
      if (after !== null && seq > after) v.mark("snapshot_reattach", { through_seq: seq });
      if (after === null || seq > after) v.baseline(seq);
    }
  }
  follow(s, viewId) { this.extra.set(s.session_id, s); this.viewIds.set(s.session_id, viewId); }
  onBinary(f) {
    if (f.binType !== ksp.BIN.output) return;
    const v = this.verifiers.get(f.sessionId);
    if (v === undefined) { this.ack(this.extra.get(f.sessionId), f.position); return; }
    if (this.inject && this.injected === null && f.sessionId === this.sessions[0].session_id && v.frames === 200) {
      // Negative check: lose this frame (or one byte of it) with no marker.
      this.injected = { kind: this.inject, seq: f.position };
      if (this.inject === "frame") { this.ack(this.sessions[0], f.position); return; }
      f = { ...f, payload: f.payload.subarray(0, f.payload.length - 1) };
    }
    if (this.mode === "slow") { this.queue.push({ s: f.sessionId, seq: f.position, payload: f.payload }); return; }
    v.frame(f.position, f.payload);
    this.ack(this.sessions.find((s) => s.session_id === f.sessionId), f.position);
  }
  ack(s, seq) {
    if (!s || !this.client) return;
    try { this.client.event("terminal.ack", { ...this.key(s), view_id: this.viewIds.get(s.session_id), through_seq: seq }); } catch { /* closed */ }
  }
  onEvent(e) {
    if (e.type === "terminal.exit" && this.onExit) this.onExit(e);
    if (e.type !== "terminal.resync") return;
    const s = this.sessions.find((x) => x.session_id === e.body.session_id);
    if (!s) return;
    if (this.mode === "slow") { this.queue.push({ s: s.session_id, marker: e.body }); return; }
    this.resync(s, e.body);
  }
  resync(s, body) {
    this.verifiers.get(s.session_id).mark("terminal.resync", { lost_from_seq: body.lost_from_seq, lost_through_seq: body.lost_through_seq });
    if (this.reattaching.has(s.session_id)) return;
    this.reattaching.add(s.session_id);
    void this.attach(s).catch((error) => { this.error = String(error); }).finally(() => this.reattaching.delete(s.session_id));
  }
  /** Slow mode: process at most slowBytesPerSecond, acking only what was processed (as a write callback would). */
  startSlow() {
    const tick = 20;
    this.timer = setInterval(() => {
      let budget = (this.slowBytesPerSecond * tick) / 1000;
      while (budget > 0 && this.queue.length) {
        const item = this.queue.shift();
        const s = this.sessions.find((x) => x.session_id === item.s);
        if (item.marker) { this.resync(s, item.marker); continue; }
        this.verifiers.get(item.s).frame(item.seq, item.payload);
        this.ack(s, item.seq);
        budget -= item.payload.length;
      }
    }, tick);
  }
  /** Disconnected mode: drop the connection, stay away, come back after the last seq. */
  startDisconnecting(everyMs, awayMs) {
    const cycle = async () => {
      while (!this.stopped) {
        await sleep(everyMs);
        if (this.stopped) break;
        this.closedOnPurpose = true;
        this.client.close();
        this.disconnects += 1;
        await sleep(awayMs);
        this.closedOnPurpose = false;
        await this.connect();
        await this.attachAll();
      }
    };
    this.cycling = cycle().catch((error) => { this.error = String(error); });
  }
  async stop() {
    this.stopped = true;
    if (this.cycling) await this.cycling;
  }
  /** After the flood: drain the slow queue, reconnect if away, and reattach anything that is not at the head. */
  async settle(heads, ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (this.mode === "slow" && this.queue.length) { await sleep(100); continue; }
      const behind = this.sessions.filter((s) => this.verifiers.get(s.session_id).lastSeq !== heads.get(s.session_id));
      if (!behind.length) return true;
      await sleep(500);
      if (this.mode !== "slow" || !this.queue.length) {
        for (const s of behind) if (!this.reattaching.has(s.session_id) && this.verifiers.get(s.session_id).lastSeq !== heads.get(s.session_id)) {
          // Reattach after the last seq: the tail if the ring holds it, else an explicit expiry.
          this.reattaching.add(s.session_id);
          await this.attach(s).catch((error) => { this.error = String(error); }).finally(() => this.reattaching.delete(s.session_id));
        }
      }
    }
    return false;
  }
  close() {
    if (this.timer) clearInterval(this.timer);
    this.closedOnPurpose = true;
    this.client?.close();
  }
}

/** The model's state from a fresh snapshot attach, installed into a headless terminal. With metaOnly, only the snapshot metadata is read (for catch-up polling). */
async function modelState(daemon, s, { metaOnly = false } = {}) {
  const chunks = new Map();
  const c = await daemon.client("kai-062-flood-model", { onBinary: (f) => { if (f.binType === ksp.BIN.snapshot_chunk && f.sessionId === s.session_id) chunks.set(f.position, Buffer.from(f.payload)); } });
  try {
    const res = await c.request("session.attach", { session_id: s.session_id, runtime_epoch: s.runtime_epoch, after_seq: null, view_id: randomUUID() });
    if (!res.ok) throw new Error(`model attach: ${res.error.code}`);
    const meta = res.body.snapshot;
    if (metaOnly) return { meta, term: null };
    const end = Date.now() + 30_000;
    while (chunks.size < meta.chunks && Date.now() < end) await sleep(20);
    if (chunks.size < meta.chunks) throw new Error(`snapshot chunks: ${chunks.size}/${meta.chunks}`);
    const payload = Buffer.concat([...Array(meta.chunks).keys()].map((i) => chunks.get(i)));
    const term = referenceTerminal(meta.cols, meta.rows, 10_000);
    await createClientBinding(term).install({ meta, payload: new Uint8Array(payload) }, { cols: meta.cols, rows: meta.rows });
    return { meta, term };
  } finally { c.close(); }
}

// --- One run ---------------------------------------------------------------------------
async function runOnce({ sessionCount, mib, values, host, runtimeDir, out }) {
  const root = `/tmp/kai062-flood-${process.pid}-${sessionCount}`;
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  const genPath = join(root, "gen.pl");
  writeFileSync(genPath, GENERATOR);
  const marker = `kai062flood-${process.pid}-${sessionCount}`;
  currentDown = () => down();
  const run = { sessions: sessionCount, mib_per_session: mib, root, started_at: new Date().toISOString() };
  let daemon = null;
  let up = null;
  const readers = [];
  const down = () => {
    for (const r of readers) r.close();
    // Keep kairosd's and the host's logs (never terminal bytes) next to the result before the root goes.
    if (up?.support && existsSync(join(up.support, "logs"))) cpSync(join(up.support, "logs"), join(out, `logs-${sessionCount}`), { recursive: true });
    if (up) {
      const d = spawnSync(process.execPath, [join(repo, "apps", "desktop", "test", "live", "throwaway-kairosd.mjs"), "down", "--root", root], { encoding: "utf8", cwd: repo });
      run.teardown = d.status === 0 ? "throwaway removed" : `throwaway down failed: ${(d.stderr || d.stdout).trim()}`;
    }
    const left = spawnSync("pgrep", ["-f", marker], { encoding: "utf8" }).stdout.trim();
    for (const pid of left ? left.split("\n") : []) { try { process.kill(Number(pid), "SIGKILL"); } catch { /* gone */ } }
    rmSync(root, { recursive: true, force: true });
  };
  try {
    const upRun = spawnSync(process.execPath, [join(repo, "apps", "desktop", "test", "live", "throwaway-kairosd.mjs"), "up", "--root", root, "--tag", `kai062fl${process.pid}s${sessionCount}`, "--model", "process", "--host-bin", host.path, "--model-entry", join(runtimeDir, "services", "kairos-term", "main.mjs")], { encoding: "utf8", cwd: repo });
    if (upRun.status !== 0) throw new Error(`throwaway up: ${upRun.stderr.trim() || upRun.stdout.trim()}`);
    up = JSON.parse(upRun.stdout.trim().split("\n").at(-1));
    daemon = new Daemon(up.support);
    run.labels = up.labels;
    const cliRun = (...args) => {
      const r = spawnSync(process.execPath, [join(repo, "apps", "cli", "dist", "main.js"), ...args], { encoding: "utf8", env: { ...process.env, KAIROS_SUPPORT: up.support }, cwd: repo });
      const body = (() => { try { const p = JSON.parse(r.stdout); return p?.response?.body ?? p?.body ?? null; } catch { return null; } })();
      if (r.status !== 0 || body === null) throw new Error(`kairos ${args.slice(0, 3).join(" ")} (${r.status}): ${(r.stderr || r.stdout).slice(0, 300)}`);
      return body;
    };
    const pids = () => {
      const hostPid = jobPid(up.labels.host);
      const term = spawnSync("pgrep", ["-f", `${runtimeDir}/services/kairos-term`], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean).map(Number);
      return { host: hostPid, kairosd: jobPid(up.labels.kairosd), term: term[0] ?? null };
    };
    const project = cliRun("project", "create", "--name", `KAI-062 flood ${sessionCount}`, "--json");
    const task = cliRun("task", "create", "--project", project.project_id, "--title", `flood x${sessionCount}`, "--json");
    const bytes = Math.round(mib * MIB);
    const wait = `while [ ! -e "$1/go" ]; do sleep 0.05; done`;
    const sessions = [];
    const memory = { samples: 0 };
    const sampleMemory = async (phase) => {
      const p = pids();
      const termKiB = rssKiB(p.term);
      const fp = p.host ? hostFootprint(await hostRows(p.host).catch(() => []), p.host) : null;
      const kdKiB = rssKiB(p.kairosd);
      const at = memory[phase] ??= { term_max_kib: 0, host_max_kib: 0, kairosd_max_kib: 0, keepers: 0 };
      at.term_max_kib = Math.max(at.term_max_kib, termKiB ?? 0);
      at.host_max_kib = Math.max(at.host_max_kib, fp?.totalKiB ?? 0);
      at.kairosd_max_kib = Math.max(at.kairosd_max_kib, kdKiB ?? 0);
      at.keepers = Math.max(at.keepers, fp?.keeperCount ?? 0);
      memory.samples += 1;
    };
    for (let i = 0; i < sessionCount; i += 1) {
      const seed = `s${String(i).padStart(2, "0")}`;
      const script = `stty raw -echo; ${wait}; /usr/bin/perl "$1/gen.pl" ${seed} ${bytes}; exec sleep 100000`;
      const s = cliRun("session", "create", "--task", task.task_id, "--provider", "generic", "--cols", String(COLS), "--rows", String(ROWS), "--json", "--", "/bin/sh", "-c", script, marker, root);
      sessions.push({ session_id: s.session_id, runtime_epoch: s.runtime_epoch ?? 1, seed });
    }
    const cancelSession = (() => {
      const script = `stty raw -echo; ${wait}; exec /usr/bin/perl -e 'my $s = ("c" x 199) . "\\r\\n"; $s = $s x 300; while (1) { syswrite(STDOUT, $s) }'`;
      const s = cliRun("session", "create", "--task", task.task_id, "--provider", "generic", "--cols", String(COLS), "--rows", String(ROWS), "--json", "--", "/bin/sh", "-c", script, marker, root);
      return { session_id: s.session_id, runtime_epoch: s.runtime_epoch ?? 1 };
    })();
    run.step = "baseline";
    await sleep(1_000);
    await sampleMemory("baseline");
    const refs = new Map(sessions.map((s) => [s.session_id, referenceStream(genPath, s.seed, bytes)]));
    run.reference_bytes_per_session = refs.get(sessions[0].session_id).length;

    const slowBps = Number(values["slow-kibps"]) * 1024;
    for (const [name, mode] of [["fast", "fast"], ["slow", "slow"], ["disconnected", "disconnected"]]) {
      const r = new Reader({ name, daemon, sessions, refs, mode, slowBytesPerSecond: slowBps, inject: name === "fast" ? values["inject-drop"] ?? null : null });
      await r.connect();
      await r.attachAll();
      readers.push(r);
    }
    const [fast, slow, away] = readers;
    // The fast reader also follows the cancel session, to see its terminal.exit.
    const cancelView = randomUUID();
    fast.follow(cancelSession, cancelView);
    const cancelAttach = await fast.client.request("session.attach", { ...cancelSession, after_seq: null, view_id: cancelView });
    if (!cancelAttach.ok) throw new Error(`cancel attach: ${cancelAttach.error.code}`);
    let exitAt = null;
    fast.onExit = (e) => { if (e.body.session_id === cancelSession.session_id) exitAt ??= Date.now(); };
    slow.startSlow();

    run.step = "flood";
    writeFileSync(join(root, "go"), "");
    const goAt = Date.now();
    away.startDisconnecting(Number(values["disconnect-every-ms"]), Number(values["disconnect-ms"]));
    log(`${sessionCount} session(s) x ${mib} MiB flooding; three readers attached`);
    const sampler = setInterval(() => { void sampleMemory("flood"); }, 1_000);

    // Cancellation once the fast reader has seen a quarter of session 1's stream.
    const firstRef = refs.get(sessions[0].session_id);
    const fv = fast.verifiers.get(sessions[0].session_id);
    const quarter = Date.now() + 120_000;
    while (fv.verifiedBytes < firstRef.length / 4 && Date.now() < quarter) await sleep(50);
    run.step = "cancel";
    const termAt = Date.now();
    const term = await daemon.call("session.terminate", { ...cancelSession, grace_ms: 1_000, command_id: randomUUID() });
    run.cancellation = { reply_ms: Date.now() - termAt, ok: term.ok, state: term.ok ? term.body.state : term.error.code };
    const exitWait = Date.now() + 10_000;
    while (exitAt === null && Date.now() < exitWait) await sleep(20);
    run.cancellation.exit_event_ms = exitAt === null ? null : exitAt - termAt;

    run.step = "wait for flood end";
    // The flood ends when the fast reader's stream of every session ends with the generator's
    // sentinel and stops moving. session.list's head_seq is the host's last state summary, not the
    // live head (0 for a running session), so the head is the fast reader's last seq; the model's
    // snapshot seq must equal it at verification.
    const heads = new Map();
    const floodEnd = Date.now() + Number(values["max-minutes"]) * 60_000 * 0.6;
    let stable = 0;
    let last = "";
    while (Date.now() < floodEnd) {
      await sleep(500);
      for (const s of sessions) heads.set(s.session_id, fast.verifiers.get(s.session_id).lastSeq);
      const now = JSON.stringify([...heads.values()]);
      const done = sessions.every((s) => fast.verifiers.get(s.session_id).endsWith(`FLOOD-DONE ${s.seed}\r\n`));
      stable = now === last ? stable + 1 : 0;
      last = now;
      if (stable >= 4 && done) break;
    }
    run.flood_ended = sessions.every((s) => fast.verifiers.get(s.session_id).endsWith(`FLOOD-DONE ${s.seed}\r\n`));
    run.flood_seconds = Math.round((Date.now() - goAt) / 100) / 10;
    clearInterval(sampler);
    run.step = "settle";
    await away.stop();
    for (const r of readers) r.settled = await r.settle(heads, 120_000);
    // The model may still trail the head: wait for every session's snapshot seq
    // to reach it before the comparison (flow control bounds the lag, it does
    // not promise zero at the moment the last byte lands).
    run.step = "model catch-up";
    for (const s of sessions) {
      const head = heads.get(s.session_id);
      let applied = null;
      const catchupEnd = Date.now() + 60_000;
      while (Date.now() < catchupEnd) {
        applied = (await modelState(daemon, s, { metaOnly: true })).meta.seq;
        if (applied >= head) break;
        await sleep(250);
      }
      if (applied !== head) run[`model_catchup_${s.seed}`] = { head, applied, reached: applied >= head };
    }
    await sampleMemory("after");

    run.step = "verify";
    // Verify.
    const rows = [];
    for (const s of sessions) {
      const ref = refs.get(s.session_id);
      const model = await modelState(daemon, s);
      const reference = referenceTerminal(model.meta.cols, model.meta.rows, 10_000);
      await writeAsync(reference, ref);
      const modelSnap = captureState(model.term, stateProbe);
      const refSnap = captureState(reference, stateProbe);
      const diffs = compareStates(refSnap, modelSnap, { keepRows: modelSnap.normal.length });
      const modelLoss = model.meta.fidelity === "gap" || (model.meta.approximations ?? []).length > 0;
      const row = {
        session: s.seed,
        head_seq: heads.get(s.session_id),
        model: { seq: model.meta.seq, fidelity: model.meta.fidelity, approximations: model.meta.approximations, scrollback_dropped_rows: model.meta.scrollback_dropped_rows, rows_compared: modelSnap.normal.length, equal_reference: diffs.length === 0, explicit_loss: modelLoss, diffs: diffs.length ? formatMismatches(diffs, 3) : null },
        readers: Object.fromEntries(readers.map((r) => [r.name, r.verifiers.get(s.session_id).summary()])),
      };
      row.model.ok = row.model.seq === row.head_seq && (row.model.equal_reference || row.model.explicit_loss);
      row.readers_ok = Object.values(row.readers).every((x) => x.silent_gaps === 0 && x.mismatches === 0 && x.doubled === 0 && x.last_seq === row.head_seq);
      rows.push(row);
      model.term.dispose?.();
      reference.dispose?.();
    }
    run.rows = rows;
    run.readers = readers.map((r) => ({ name: r.name, attaches: r.attachLog, attach_detail: r.attachDetail ?? [], disconnects: r.disconnects, settled: r.settled, error: r.error ?? null, injected: r.injected }));
    // KAI-089's heartbeat-load finding: the kairosd-to-host link drops many times a minute on
    // --model process. Count the drops here and say whether they cost resyncs or seq gaps.
    try {
      const kdLog = readFileSync(join(up.support, "logs", "kairosd.log"), "utf8");
      const drops = kdLog.split("\n").filter((l) => l.includes(`"host.link"`) && l.includes(`"reconnecting"`)).length;
      const resyncs = readers.reduce((n, r) => n + [...r.verifiers.values()].reduce((m, v) => m + v.markers.length, 0), 0);
      const gaps = rows.reduce((n, r) => n + Object.values(r.readers).reduce((m, x) => m + x.silent_gaps, 0), 0);
      run.host_link = { drops, per_minute: Math.round((drops / Math.max(1, run.flood_seconds / 60)) * 10) / 10, reader_resync_markers: resyncs, silent_seq_gaps: gaps, note: "drops are pre-existing (KAI-089, 1dd1f0b8); the gate's readers must see any lost span as an explicit marker" };
    } catch { /* no kairosd log captured */ }
    const kib = (phase, key) => memory[phase]?.[key] ?? null;
    const termPeak = Math.max(kib("flood", "term_max_kib") ?? 0, kib("after", "term_max_kib") ?? 0);
    const hostPeak = Math.max(kib("flood", "host_max_kib") ?? 0, kib("after", "host_max_kib") ?? 0);
    run.memory = {
      samples: memory.samples,
      kairos_term: { baseline_mib: toMiB(kib("baseline", "term_max_kib")), peak_mib: toMiB(termPeak), after_mib: toMiB(kib("after", "term_max_kib")), marginal_per_session_mib: toMiB(((kib("after", "term_max_kib") ?? 0) - (kib("baseline", "term_max_kib") ?? 0)) / sessionCount) },
      host_footprint: { peak_mib: toMiB(hostPeak), keepers: kib("flood", "keepers") },
      kairosd: { peak_mib: toMiB(kib("flood", "kairosd_max_kib")) },
    };
    run.bounds = {
      "M3-C10 kairos-term RSS at 30 sessions <= 400 MiB": sessionCount === 30 ? run.memory.kairos_term.peak_mib <= BOUNDS.m3_c10_rss_30_mib : "n/a (not 30 sessions)",
      "M3-C10 marginal per session <= 12 MiB": run.memory.kairos_term.marginal_per_session_mib <= BOUNDS.m3_c10_marginal_mib,
      "G4 host footprint <= 200 MiB": run.memory.host_footprint.peak_mib <= BOUNDS.g4_host_mib,
    };
    run.pass = run.flood_ended && rows.every((r) => r.model.ok && r.readers_ok) && readers.every((r) => r.settled && !r.error) && run.cancellation.ok;
    return run;
  } catch (error) {
    run.error = `${run.step ?? "setup"}: ${error.stack ?? error}`;
    run.readers = readers.map((r) => ({ name: r.name, error: r.error ?? null, lost_at: r.lostAt ?? null }));
    run.pass = false;
    return run;
  } finally {
    run.finished_at = new Date().toISOString();
    currentDown = null;
    down();
  }
}
let currentDown = null;

async function main() {
  const { values } = cli();
  if (!values.out) throw new Error("usage: flood-e2e.mjs --out <dir> [--sessions 1,30] [--mib-1 32] [--mib-30 8] [--host-bin <kairos-pty>] [--inject-drop frame|bytes]");
  if (values["inject-drop"] && !["frame", "bytes"].includes(values["inject-drop"])) throw new Error("--inject-drop is frame or bytes");
  const out = resolve(values.out);
  mkdirSync(out, { recursive: true });
  const host = hostBinary(values["host-bin"]);
  if (!host) throw new Error("no cached release kairos-pty matches HEAD's Rust sources; build one (cargo build --release --locked -p kairos-pty) through heavy and pass --host-bin");
  for (const built of [join(repo, "apps", "cli", "dist", "main.js"), join(repo, "services", "kairosd", "dist", "main.js")]) if (!existsSync(built)) throw new Error(`missing ${built}; run pnpm run build first`);
  const commit = git("rev-parse", "HEAD").stdout.trim();
  const runtimeDir = join(homedir(), "Library", "Caches", "kairos", "kai062-flood-runtime", `${process.pid}`);
  const { stageRuntime } = await import(pathToFileURL(join(repo, "scripts", "cli-runtime.mjs")).href);
  const result = { criterion: "Outline 2.6 / master plan 5.2 'Output flood': hard bounds hold, cancellation responsive, zero silent parser data loss (KAI-062)", commit, dirty: git("status", "--porcelain").stdout.trim() !== "", host_bin: host, inject_drop: values["inject-drop"] ?? null, bounds: BOUNDS, runs: [] };
  const write = () => writeFileSync(join(out, "flood-e2e.json"), `${JSON.stringify(result, null, 2)}\n`);
  const stop = (why) => {
    result.error = why;
    try { currentDown?.(); } catch { /* best effort */ }
    write();
    rmSync(runtimeDir, { recursive: true, force: true });
    process.exit(124);
  };
  setTimeout(() => stop(`timed out after ${values["max-minutes"]} min`), Number(values["max-minutes"]) * 60_000).unref();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => stop(`stopped by ${signal}`));
  try {
    stageRuntime({ repo, out: runtimeDir, commit, host: host.path, relocatable: true });
    for (const count of values.sessions.split(",").map(Number)) {
      const mib = Number(count === 1 ? values["mib-1"] : values["mib-30"]);
      log(`run: ${count} session(s), ${mib} MiB each`);
      const run = await runOnce({ sessionCount: count, mib, values, host, runtimeDir, out });
      result.runs.push(run);
      write();
      log(run.error ? `run ${count}: FAIL at ${run.error}` : `run ${count}: ${run.pass ? "PASS" : "FAIL"}; kairos-term peak ${run.memory.kairos_term.peak_mib} MiB, host ${run.memory.host_footprint.peak_mib} MiB, cancel reply ${run.cancellation.reply_ms} ms exit ${run.cancellation.exit_event_ms} ms`);
    }
  } finally {
    rmSync(runtimeDir, { recursive: true, force: true });
  }
  const gate = result.runs.length > 0 && result.runs.every((r) => r.pass);
  if (values["inject-drop"]) {
    // The gate must fail, and on the injected session's fast reader.
    const detected = result.runs.every((r) => !r.pass && !r.error && r.rows[0].readers.fast[values["inject-drop"] === "frame" ? "silent_gaps" : "mismatches"] > 0);
    result.negative_check = { injected: values["inject-drop"], gate_failed: !gate, detected };
    result.pass = detected;
  } else {
    result.pass = gate;
  }
  write();
  log(`${result.pass ? "PASS" : "FAIL"}${values["inject-drop"] ? " (negative check)" : ""}; ${join(out, "flood-e2e.json")}`);
  return result.pass;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((pass) => process.exit(pass ? 0 : 1), (error) => { process.stderr.write(`flood-e2e: ${error.stack ?? error}\n`); process.exit(1); });
}
