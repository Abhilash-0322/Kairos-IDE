// Controller epoch, crash-loop bound, and spike session records: M1 sections
// 2, 3, 5.4, and 7. The singleton lock is in lock.ts (the M5-C9 exemption).
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { EXIT, StartupError, writeFileAtomic } from "./files.js";
import type { Layout } from "./paths.js";

/** M1 section 3: read, add 1, replace atomically. A missing file reads as 0. */
export function incrementControllerEpoch(path: string): number {
  let previous = 0;
  if (existsSync(path)) {
    const text = readFileSync(path, "utf8").trim();
    if (!/^\d+$/.test(text)) {
      throw new StartupError(EXIT.dataError, `${path} does not hold an integer`);
    }
    previous = Number(text);
  }
  const next = previous + 1;
  writeFileAtomic(path, String(next));
  return next;
}

export const CRASH_WINDOW_MS = 10 * 60_000;
export const CRASH_LIMIT = 5;

export type CrashVerdict = { unclean: boolean; count: number; faulted: boolean };

/**
 * M1 section 5.4. A start is unclean when an earlier run existed (the epoch
 * file is present) but left no clean-stop marker. Five unclean starts within
 * ten minutes fault the coordinator: it exits 0 so launchd's
 * `KeepAlive: { SuccessfulExit: false }` stops relaunching it.
 */
export function assessCrashLoop(layout: Layout, now = Date.now(), stopRequested = false): CrashVerdict {
  const priorRun = existsSync(layout.epoch);
  // KAI-159: a stop the OS asked for (its stop marker) that the OS then cut short is not a crash.
  const clean = existsSync(layout.cleanStop) || stopRequested;
  rmSync(layout.cleanStop, { force: true });
  let state = { count: 0, last_crash_at: 0 };
  if (existsSync(layout.crashCount)) {
    try {
      const parsed = JSON.parse(readFileSync(layout.crashCount, "utf8")) as typeof state;
      if (Number.isInteger(parsed.count) && Number.isFinite(parsed.last_crash_at)) {
        state = parsed;
      }
    } catch {
      // A torn counter reads as zero; it only bounds restarts.
    }
  }
  if (!priorRun || clean) {
    return { unclean: false, count: state.count, faulted: false };
  }
  const count = now - state.last_crash_at > CRASH_WINDOW_MS ? 1 : state.count + 1;
  writeFileAtomic(layout.crashCount, JSON.stringify({ count, last_crash_at: now }));
  const faulted = count >= CRASH_LIMIT;
  if (faulted) {
    writeFileAtomic(layout.fault, JSON.stringify({ reason: "crash_loop", count, window_ms: CRASH_WINDOW_MS, at: new Date(now).toISOString() }));
  }
  return { unclean: true, count, faulted };
}

/** KAI-159: written first thing on SIGTERM; read (and consumed) at the next start. */
export interface StopMarker {
  /** When kairosd received the signal (Unix ms). */
  at: number;
  signal: string;
  pid: number;
}

export const STOP_MARKER_FILE = "kairosd.stop-marker";

/**
 * Written synchronously, before anything else in the stop, because the OS may kill kairosd before
 * its clean stop ends (2026-12-07: crash_loop.unclean_start after a restart). Never throws.
 */
export function writeStopMarker(runDir: string, signal: string, now = Date.now()): void {
  try {
    writeFileAtomic(join(runDir, STOP_MARKER_FILE), JSON.stringify({ at: now, signal, pid: process.pid } satisfies StopMarker));
  } catch {
    // A full disk must not keep kairosd from stopping.
  }
}

/** Reads and consumes the marker the last kairosd left (kept as `.last` for diagnosis). */
export function takeStopMarker(runDir: string): StopMarker | null {
  const path = join(runDir, STOP_MARKER_FILE);
  if (!existsSync(path)) return null;
  let marker: StopMarker | null = null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<StopMarker>;
    if (typeof parsed.at === "number" && Number.isFinite(parsed.at) && typeof parsed.signal === "string") marker = { at: parsed.at, signal: parsed.signal, pid: Number(parsed.pid ?? 0) };
  } catch {
    marker = null;
  }
  try { renameSync(path, `${path}.last`); } catch { rmSync(path, { force: true }); }
  return marker;
}

export function markCleanStop(layout: Layout): void {
  writeFileAtomic(layout.cleanStop, new Date().toISOString());
}

// ---- Spike session records (M1 section 2) ----

export type SessionState = "starting" | "running" | "terminating" | "exited" | "failed" | "orphaned" | "unmanaged";

export type SessionRecord = {
  session_id: string;
  runtime_epoch: number;
  state: SessionState;
  argv: string[];
  cwd: string;
  cols: number;
  rows: number;
  env_names: string[];
  task_id: string;
  agent_id: string;
  resume_argv: string[] | null;
  /** By command_id. A failure receipt carries `error` and a null `result` (M4 section 7.3 rule 8). */
  receipts: Record<string, Receipt>;
  intent: { kind: "create" | "resume"; command_id: string; runtime_epoch: number; input_hash?: string } | null;
  remediation: string | null;
  /** M2 Exit record once the host reports one. */
  exit?: unknown;
  /** Outline 1.7: a Phase 1 session, kept in M5 (launch/runtime.ts); never written to this file. */
  durable?: true;
  /** kairosd is ending, or ended, this generation: it sat idle (KAI-156, launch/idle-exit.ts), or a pause closed it (KAI-220). */
  end_cause?: { reason: "idle_exit"; idle_minutes: number; idle_since: string } | { reason: "paused"; by: "user" | "kairos"; paused_at: string };
};

export type SessionFile = { version: 1; sessions: SessionRecord[] };

/**
 * A command's stored outcome (M4 section 7.3). `input_hash` is the hash of the
 * request body without command_id (inputHash); a replay must match type and
 * hash (M5 section 5.2). Receipts written before the hash existed have none,
 * and match by type alone.
 */
export type Receipt = { type: string; result: unknown; error?: { code: string; message: string; retryable: boolean }; input_hash?: string };

/** Canonical JSON: object keys sorted at every depth, so equal bodies hash equal. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.keys(value as Record<string, unknown>).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

/** M5 section 5.2's input_hash: sha256 of the canonical request body without command_id. */
export function inputHash(body: Record<string, unknown>): string {
  const { command_id: _commandId, ...rest } = body;
  return createHash("sha256").update(canonicalJson(rest)).digest("hex");
}

const STATES = new Set(["starting", "running", "terminating", "exited", "failed", "orphaned", "unmanaged"]);

function validRecord(value: unknown): value is SessionRecord {
  const r = value as SessionRecord;
  return (
    typeof r === "object" &&
    r !== null &&
    typeof r.session_id === "string" &&
    Number.isInteger(r.runtime_epoch) &&
    r.runtime_epoch >= 1 &&
    STATES.has(r.state) &&
    Array.isArray(r.argv) &&
    typeof r.task_id === "string" &&
    typeof r.agent_id === "string" &&
    typeof r.receipts === "object" &&
    r.receipts !== null
  );
}

/** Missing reads as empty. Anything unparseable exits 22 and leaves the file untouched. */
export function loadSessions(path: string): SessionFile {
  if (!existsSync(path)) {
    return { version: 1, sessions: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new StartupError(EXIT.dataError, `${path} is not valid JSON (${(error as Error).message}); preserved as is`);
  }
  const file = parsed as SessionFile;
  if (file?.version !== 1 || !Array.isArray(file.sessions) || !file.sessions.every(validRecord)) {
    throw new StartupError(EXIT.dataError, `${path} does not match the spike record shape; preserved as is`);
  }
  return file;
}

export function saveSessions(path: string, file: SessionFile): void {
  writeFileAtomic(path, `${JSON.stringify(file, null, 2)}\n`);
}

export const REMEDIATION_HOST_ABSENT = "The PTY host is not running, so this runtime ended. Use explicit resume to start a new generation; nothing was replayed.";

/**
 * M1 section 7 for a host link that is `absent` or `lost`: the rows that need
 * no host report. Rows 6 and 10 orphan live records, rows 14 and 16 fail an
 * unfinished intent, and row 11 leaves terminal records unchanged.
 * Returns the number of records changed.
 */
export function reconcileWithoutHost(file: SessionFile): number {
  let changed = 0;
  for (const record of file.sessions) {
    if (record.intent) {
      completeIntent(record, {
        ok: false,
        error: { code: "E_SPAWN_FAILED", message: "the spawn never reached a PTY host", retryable: false },
        remediation: `The ${record.intent.kind} at epoch ${record.intent.runtime_epoch} never reached a PTY host. It was not retried; start it again explicitly.`,
      });
      changed += 1;
    } else if (record.state === "running" || record.state === "terminating" || record.state === "starting") {
      record.state = "orphaned";
      record.remediation = REMEDIATION_HOST_ABSENT;
      changed += 1;
    }
  }
  return changed;
}

/** M1 section 8 state vocabulary: host state to KSP SessionView state. */
export function kspState(hostState: unknown): SessionState {
  switch (hostState) {
    case "spawning":
      return "starting";
    case "running":
      return "running";
    case "terminating":
    case "exiting":
      return "terminating";
    case "exited":
      return "exited";
    default:
      return "failed";
  }
}

export type HostSummary = { session_id: string; runtime_epoch: number; state: string; lease_gen: number; exit: unknown };

/**
 * M1 section 7 against a live host's `session.list`, by identity only (never
 * PID). Spike subset: rows 1 to 6, 8 to 11, and 13 to 14. Row 7's terminate
 * re-send, `session.release` in rows 3 and 4, and row 12's `unmanaged` record
 * are not built yet. Returns the keys adopted as `running`, whose lease the
 * caller raises (row 1).
 */
export function reconcileWithHost(file: SessionFile, hosts: HostSummary[]): { changed: number; adoptedRunning: HostSummary[] } {
  let changed = 0;
  const adoptedRunning: HostSummary[] = [];
  for (const record of file.sessions) {
    const same = hosts.find((h) => h.session_id === record.session_id && h.runtime_epoch === record.runtime_epoch);
    const other = hosts.find((h) => h.session_id === record.session_id && h.runtime_epoch !== record.runtime_epoch);
    const before = JSON.stringify(record);
    if (record.intent) {
      if (same) {
        finishIntentFromHost(record, same.state); // Rows 13 and 15, with the receipt a retry returns.
      } else {
        reconcileWithoutHost({ version: 1, sessions: [record] }); // rows 14 and 16
      }
    } else if (record.state === "running" || record.state === "terminating" || record.state === "starting") {
      if (same) {
        record.state = kspState(same.state); // rows 1 to 4 and 8 to 9
        if (same.state === "exited" || same.state === "failed") {
          record.exit = same.exit;
        }
      } else if (other && record.state === "running") {
        record.state = "orphaned"; // row 5
        record.remediation = `The host runs this session at epoch ${other.runtime_epoch}, not ${record.runtime_epoch}. Adoption was refused and no command was sent.`;
      } else {
        reconcileWithoutHost({ version: 1, sessions: [record] }); // rows 6 and 10
      }
    }
    if (same && same.state === "running" && record.state === "running") {
      adoptedRunning.push(same);
    }
    if (JSON.stringify(record) !== before) {
      changed += 1;
    }
  }
  return { changed, adoptedRunning };
}

/**
 * Finishes a create or resume intent and writes the receipt that a retry with
 * the same command_id returns (M1 section 8; review B2). Success records the
 * host's state; failure records the error and remediation.
 */
export function completeIntent(
  record: SessionRecord,
  outcome: { ok: true; hostState: unknown } | { ok: false; error: { code: string; message: string; retryable: boolean }; remediation: string },
): void {
  const intent = record.intent;
  if (!intent) {
    return;
  }
  const type = intent.kind === "create" ? "session.create" : "session.resume";
  const key = { session_id: record.session_id, runtime_epoch: record.runtime_epoch };
  record.intent = null;
  if (outcome.ok) {
    // The command may have ended before the host's answer was read; the exit is the newer report (KAI-240).
    record.state = record.exit == null ? kspState(outcome.hostState) : "exited";
    record.receipts[intent.command_id] = { type, result: intent.kind === "create" ? { ...key, created: true } : key, ...(intent.input_hash ? { input_hash: intent.input_hash } : {}) };
  } else {
    record.state = "failed";
    record.remediation = outcome.remediation;
    record.receipts[intent.command_id] = { type, result: null, error: outcome.error, ...(intent.input_hash ? { input_hash: intent.input_hash } : {}) };
  }
}

/**
 * Closes an open intent from a host report of its key (review NB1). `spawning`
 * is not final, so the intent stays open. `failed` is an E_SPAWN_FAILED
 * outcome with a failure receipt. Any other state is a success. Returns
 * whether the intent closed.
 */
export function finishIntentFromHost(record: SessionRecord, hostState: unknown): boolean {
  if (!record.intent || hostState === "spawning") {
    return false;
  }
  if (hostState === "failed") {
    completeIntent(record, {
      ok: false,
      error: { code: "E_SPAWN_FAILED", message: "the PTY host could not start the command", retryable: false },
      remediation: "The PTY host could not start this command. Nothing was retried; check argv and cwd, then create it again.",
    });
  } else {
    completeIntent(record, { ok: true, hostState });
  }
  return true;
}
