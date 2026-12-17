// KAI-195: what this Mac owes a drain, and Settings › Updates' Drain now button (install.schema.json).
//   install.status  runs the canonical checkout's scripts/install-tier.mjs (`pending --json`), the one
//                   classifier the CI guard and the drain scripts share, and answers the commits since
//                   the last drain that need one. The canonical checkout is the repository the newest
//                   installed install-cli receipt was built from. The answer is reused for max_age_ms
//                   (default one minute); the drain job's state is read fresh every time.
//   install.drain   the maintainer's approval of one drain (master plan section 5.1). It starts the checkout's
//                   scripts/drain-launch.mjs, which registers a one-shot launchd job (local.kairos.drain)
//                   that pauses every agent (KAI-220), stops kairosd and kairos-pty and runs install-cli;
//                   the job outlives kairosd. It refuses while a job runs or when nothing is owed.
// Neither type is reachable remotely (remote_access null).
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { locateGit } from "@kairos/git";
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry } from "./ksp/handlers.js";
import type { Build } from "./schedule/builds.js";

export const DRAIN_LABEL = "local.kairos.drain";
const DEFAULT_MAX_AGE_MS = 60_000;
const SCRIPT_TIMEOUT_MS = 60_000;
const SHA = /^[0-9a-f]{40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface InstallOptions {
  support: string;
  home?: string;
  node?: string;
  now?: () => number;
  /** Whether the drain job is running (default: launchctl print). */
  jobRunning?: () => Promise<boolean>;
  /** The CLI the drain pauses and resumes agents with (default: this runtime's `bin/kairos`; null uses PATH). */
  cli?: string | null;
  /** KAI-246: this Mac's heavy builds, to say what a queued drain waits for. */
  builds?: () => Promise<Build[]>;
}

/** `<runtime>/bin/kairos` of the runtime this module runs from (an app or install-cli runtime); null in a checkout. */
export function runtimeCli(from = dirname(fileURLToPath(import.meta.url))): string | null {
  for (let dir = from, i = 0; i < 6; i += 1, dir = dirname(dir)) {
    if (existsSync(join(dir, "manifest.json")) && existsSync(join(dir, "bin", "kairos"))) return join(dir, "bin", "kairos");
  }
  return null;
}

interface Run { code: number; stdout: string; stderr: string }

const run = (file: string, args: string[], cwd?: string): Promise<Run> => new Promise((done) => {
  execFile(file, args, { cwd, timeout: SCRIPT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, encoding: "utf8", env: { ...process.env, PATH: `${process.env["PATH"] ?? ""}:/usr/bin:/bin:/usr/sbin:/sbin` } }, (error, stdout, stderr) => {
    const code = error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1;
    done({ code, stdout, stderr });
  });
});

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
const tail = (text: string): string => clip(text.trim().split("\n").slice(-3).join(" "), 600);

/** The repository the newest installed install-cli receipt was built from. */
export function canonicalRepository(support: string): string | null {
  let best: { at: number; repository: string } | null = null;
  let names: string[] = [];
  try { names = readdirSync(support); } catch { return null; }
  for (const name of names) {
    const match = /^cli-install-[0-9a-f]{40}-(\d+)\.json$/.exec(name);
    if (!match) continue;
    try {
      const receipt = JSON.parse(readFileSync(join(support, name), "utf8")) as { status?: unknown; source?: { repository?: unknown } };
      const repository = receipt.source?.repository;
      if (receipt.status !== "installed" || typeof repository !== "string") continue;
      const at = Number(match[1]);
      if (best === null || at > best.at) best = { at, repository };
    } catch { /* unreadable receipt: skip */ }
  }
  return best?.repository ?? null;
}

/** The newest drain job's log (~/Library/Caches/kairos/drain-<stamp>/drain.log). */
export function newestDrainLog(home: string): string | null {
  const caches = join(home, "Library", "Caches", "kairos");
  let best: { at: number; log: string } | null = null;
  let names: string[] = [];
  try { names = readdirSync(caches); } catch { return null; }
  for (const name of names) {
    if (!/^drain-\d{8}T\d{6}Z$/.test(name)) continue;
    const log = join(caches, name, "drain.log");
    try { const at = statSync(log).mtimeMs; if (best === null || at > best.at) best = { at, log }; } catch { /* no log yet */ }
  }
  return best?.log ?? null;
}

const launchdJobRunning = async (): Promise<boolean> => {
  if (process.platform !== "darwin") return false;
  const uid = process.getuid?.() ?? 0;
  const result = await run("/bin/launchctl", ["print", `gui/${uid}/${DRAIN_LABEL}`]);
  return result.code === 0 && /\bstate = running\b/.test(result.stdout);
};

interface PendingCommit { sha?: unknown; subject?: unknown; tasks?: unknown; reasons?: unknown }
interface Pending {
  repository?: unknown; target?: unknown; drain_owed?: unknown;
  last_drain?: { commit?: unknown; finished?: unknown } | null;
  drain?: { commits?: PendingCommit[] } | null;
}

/**
 * `waiting` says the job is queued behind other heavy builds: agents still work, and nothing stops
 * until its turn. `ahead` names those builds; the times are estimates (schedules.schema.json Build).
 */
export type DrainJob = { running: boolean; log: string | null; waiting: boolean; ahead: string[]; expected_start: string | null; expected_end: string | null };

export type InstallStatus = {
  available: boolean; note: string | null; repository: string | null; target: string | null;
  last_drain: { commit: string; finished: string | null } | null; drain_owed: boolean;
  commits: Array<{ sha: string; subject: string; tasks: string[]; reasons: string[] }>;
  job: DrainJob; checked_at: string;
};
type Owed = Omit<InstallStatus, "job">;

const strings = (value: unknown, max: number): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string").slice(0, 50).map((v) => clip(v, max)) : []);

/** Maps `install-tier.mjs pending --json` to the response's owed part. */
export function owedFrom(pending: Pending, repository: string, checkedAt: string): Owed {
  const target = typeof pending.target === "string" && SHA.test(pending.target) ? pending.target : null;
  const last = pending.last_drain;
  const lastDrain = last && typeof last.commit === "string" && SHA.test(last.commit)
    ? { commit: last.commit, finished: typeof last.finished === "string" ? clip(last.finished, 64) : null } : null;
  const commits = (pending.drain?.commits ?? []).filter((c) => typeof c.sha === "string" && SHA.test(c.sha)).slice(0, 200).map((c) => ({
    sha: c.sha as string, subject: clip(typeof c.subject === "string" ? c.subject : "", 1000), tasks: strings(c.tasks, 32), reasons: strings(c.reasons, 1000),
  }));
  let note: string | null = null;
  if (lastDrain === null) note = "No installed install-cli receipt names a commit in this checkout, so what a drain owes is unknown.";
  else if (pending.drain === null) note = `The last drain's commit ${lastDrain.commit.slice(0, 8)} is not in this checkout.`;
  return { available: true, note, repository, target, last_drain: lastDrain, drain_owed: pending.drain_owed === true && commits.length > 0, commits, checked_at: checkedAt };
}

export class InstallMonitor {
  readonly #o: Required<Omit<InstallOptions, "jobRunning" | "cli">> & { jobRunning: () => Promise<boolean>; cli: string | null };
  #cached: { at: number; owed: Owed } | null = null;
  #pending: Promise<Owed> | null = null;
  readonly #drains = new Map<string, Promise<Record<string, unknown>>>();

  constructor(options: InstallOptions) {
    this.#o = { support: options.support, home: options.home ?? homedir(), node: options.node ?? process.execPath, now: options.now ?? Date.now, builds: options.builds ?? (async () => []), jobRunning: options.jobRunning ?? launchdJobRunning, cli: options.cli === undefined ? runtimeCli() : options.cli };
  }

  #unavailable(note: string, repository: string | null): Owed {
    return { available: false, note, repository, target: null, last_drain: null, drain_owed: false, commits: [], checked_at: new Date(this.#o.now()).toISOString() };
  }

  async #compute(): Promise<Owed> {
    if (process.platform === "win32") return this.#unavailable("Installing from Kairos is not available on Windows. Run the installer again instead.", null);
    const repository = canonicalRepository(this.#o.support);
    if (repository === null) return this.#unavailable("No installed install-cli receipt names the canonical checkout.", null);
    const script = join(repository, "scripts", "install-tier.mjs");
    if (!existsSync(script)) return this.#unavailable(`${script} is missing; the canonical checkout is older than KAI-195.`, repository);
    const result = await run(this.#o.node, [script, "pending", "--json", "--repo", repository, "--support", this.#o.support], repository);
    if (result.code !== 0) return this.#unavailable(clip(`install-tier.mjs pending failed (exit ${result.code}): ${tail(result.stderr || result.stdout)}`, 2000), repository);
    try { return owedFrom(JSON.parse(result.stdout) as Pending, repository, new Date(this.#o.now()).toISOString()); }
    catch { return this.#unavailable("install-tier.mjs pending did not answer JSON.", repository); }
  }

  async #owed(maxAge: number): Promise<Owed> {
    if (this.#cached !== null && this.#o.now() - this.#cached.at <= maxAge) return this.#cached.owed;
    this.#pending ??= this.#compute().then((owed) => { this.#cached = { at: this.#o.now(), owed }; return owed; }).finally(() => { this.#pending = null; });
    return this.#pending;
  }

  async status(maxAge = DEFAULT_MAX_AGE_MS): Promise<InstallStatus> {
    const [owed, running] = await Promise.all([this.#owed(maxAge), this.#o.jobRunning().catch(() => false)]);
    return { ...owed, job: { ...(await this.#queued(running)), log: newestDrainLog(this.#o.home) } };
  }

  /** Where the running job stands in the heavy queue. Unreadable or not listed: running, with no estimate. */
  async #queued(running: boolean): Promise<Omit<DrainJob, "log">> {
    const builds = running ? await this.#o.builds().catch(() => []) : [];
    const index = builds.findIndex((b) => b.kind === "drain");
    const drain = builds[index];
    if (drain === undefined) return { running, waiting: false, ahead: [], expected_start: null, expected_end: null };
    const known = drain.start_known;
    return {
      running, waiting: drain.state === "waiting",
      ahead: builds.slice(0, index).map((b) => clip(b.task_key === null ? b.title : `${b.task_key}: ${b.title}`, 240)),
      expected_start: known ? drain.expected_start : null,
      expected_end: known && drain.estimate !== "none" ? drain.expected_end : null,
    };
  }

  drain(commandId: string, expected: string): Promise<Record<string, unknown>> {
    const prior = this.#drains.get(commandId);
    if (prior) return prior;
    const answer = this.#startDrain(expected);
    this.#drains.set(commandId, answer);
    answer.catch(() => this.#drains.delete(commandId));
    return answer;
  }

  async #startDrain(expected: string): Promise<Record<string, unknown>> {
    const refuse = (reason: string, message: string, log: string | null = null) => ({ started: false, reason, message: clip(message, 2000), log });
    const status = await this.status(0);
    if (!status.available || status.repository === null) return refuse("unavailable", status.note ?? "The canonical checkout is unknown.");
    if (status.job.running) return refuse("running", "A drain job is already running.", status.job.log);
    if (!status.drain_owed) return refuse("not_owed", "Nothing since the last drain needs one.");
    const repository = status.repository;
    const ancestor = await run(locateGit(), ["-C", repository, "merge-base", "--is-ancestor", expected, status.target ?? "refs/remotes/origin/main"]);
    if (ancestor.code !== 0) failWith(kspError("E_INVALID_ARGUMENT", `expected ${expected.slice(0, 8)} is not on origin/main`));
    const script = join(repository, "scripts", "drain-launch.mjs");
    if (!existsSync(script)) return refuse("unavailable", `${script} is missing; the canonical checkout is older than KAI-195.`);
    const notify = status.commits.flatMap((c) => c.tasks)[0];
    const args = [script, "--json", "--repo", repository, "--support", this.#o.support, "--home", this.#o.home, "--expected", expected, ...(notify ? ["--notify-task", notify] : []), ...(this.#o.cli ? ["--kairos", this.#o.cli] : [])];
    const result = await run(this.#o.node, args, repository);
    this.#cached = null;
    if (result.code === 3) return refuse("running", "A drain job is already running.", newestDrainLog(this.#o.home));
    if (result.code !== 0) return refuse("unavailable", `drain-launch.mjs failed (exit ${result.code}): ${tail(result.stderr || result.stdout)}`);
    let log: string | null = null;
    try { const parsed = JSON.parse(result.stdout) as { log?: unknown }; log = typeof parsed.log === "string" ? clip(parsed.log, 4096) : null; } catch { /* the job still started */ }
    return { started: true, reason: null, message: "Drain queued: when its turn comes, agents pause, kairosd and kairos-pty stop, and install-cli installs origin/main. Kairos.app closes and reopens.", log };
  }
}

/** `install.status` and `install.drain`. */
export function registerInstall(handlers: HandlerRegistry, monitor: InstallMonitor): void {
  handlers.register("install.status", async (_request, body) => {
    const maxAge = body["max_age_ms"];
    if (maxAge !== undefined && !(Number.isSafeInteger(maxAge) && (maxAge as number) >= 0 && (maxAge as number) <= 600_000)) {
      failWith(kspError("E_INVALID_ARGUMENT", "max_age_ms must be an integer from 0 to 600000"));
    }
    return monitor.status(typeof maxAge === "number" ? maxAge : undefined);
  });
  handlers.register("install.drain", async (request, body) => {
    if (request.readonly) failWith(kspError("E_PROTOCOL_MAJOR", "install.drain requires a compatible writable connection"));
    const commandId = body["command_id"];
    const expected = body["expected"];
    if (typeof commandId !== "string" || !UUID.test(commandId)) failWith(kspError("E_INVALID_ARGUMENT", "command_id must be a lowercase UUIDv7"));
    if (typeof expected !== "string" || !SHA.test(expected)) failWith(kspError("E_INVALID_ARGUMENT", "expected must be a 40-character commit SHA"));
    return monitor.drain(commandId as string, expected as string);
  });
}
