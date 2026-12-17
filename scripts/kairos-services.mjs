#!/usr/bin/env node
// The real kairos-services (M13 sections 6, 6.4, 7, 8). The app payload ships it
// as <rt>/bin/kairos-services.js beside service-units.mjs; the app runs
// `<rt>/node/bin/node <rt>/bin/kairos-services.js ensure` after staging. It
// installs, activates, inspects, and removes the two LaunchAgents that
// scripts/install-cli.mjs writes (same plists, from service-units.mjs), and
// garbage-collects old app runtimes (U6). macOS only in Phase 0.
//
// "This runtime" is always the folder the script runs from:
// <support>/runtime/<version>/bin/kairos-services.js. It refuses to run anywhere else.
//
// Units: the user's real labels by default. KAIROS_SERVICE_LABEL_PREFIX picks
// throwaway labels for drills. A support folder other than the user's default
// with the default labels is refused, so a drill can never replace the user's
// kairosd unit (KAI-079 decision A, KAI-081).
//
// Usage: kairos-services ensure|activate|status|remove [--drain]|gc
// Output: one JSON object on stdout. Exit 0 on success, 3 on a refusal, 1 on error.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LABELS, labelsFor, servicePlist } from "./service-units.mjs";

export const LABEL_PREFIX_ENV = "KAIROS_SERVICE_LABEL_PREFIX";
const UNITS = ["host", "coordinator"];
/** Session states that still own a process or may start one (M1 section 8). */
const ENDED = new Set(["exited", "failed"]);
const DRAIN_WAIT_MS = 15_000;

export class Refusal extends Error {}

/** <support>/runtime/<version>/bin/<script> → the runtime layout, or a refusal. */
export function layoutOf(scriptPath) {
  const rt = dirname(dirname(scriptPath));
  const runtimeDir = dirname(rt);
  const support = dirname(runtimeDir);
  const version = basename(rt);
  if (basename(runtimeDir) !== "runtime" || version.startsWith(".")) {
    throw new Refusal(`kairos-services runs only from <support>/runtime/<version>/bin, not ${rt}`);
  }
  return { rt, version, runtimeDir, support, run: join(support, "run"), logs: join(support, "logs") };
}

export const defaultSupport = (home = homedir()) => join(home, "Library", "Application Support", "Kairos");

/** The labels to use, refusing the user's real labels for any other support folder. */
export function labelsForLayout(layout, env = process.env, home = homedir()) {
  const prefix = env[LABEL_PREFIX_ENV];
  if (prefix) {
    const labels = labelsFor(prefix);
    if (labels.coordinator === LABELS.coordinator) throw new Refusal(`${LABEL_PREFIX_ENV} must differ from the default prefix`);
    return labels;
  }
  const real = (path) => (existsSync(path) ? realpathSync(path) : path);
  if (real(layout.support) !== real(defaultSupport(home))) {
    throw new Refusal(`support folder ${layout.support} is not the user's default; set ${LABEL_PREFIX_ENV} so the user's units are never replaced`);
  }
  return LABELS;
}

/**
 * The runtime folder a plist names. The program may be <rt>/node/bin/node,
 * <rt>/kairos-pty/kairos-pty, or a stable copy outside any runtime (KAI-113),
 * so the runtime's own entry decides first: <rt>/kairosd/main.js for the
 * coordinator, --model-entry <rt>/kairos-term/main.js for the host.
 */
export function rtNamedBy(plistText) {
  const array = /<key>ProgramArguments<\/key><array>(.*?)<\/array>/s.exec(plistText)?.[1];
  if (!array) return null;
  const args = [...array.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1].replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"));
  if (!args.length) return null;
  const model = args[args.indexOf("--model-entry") + 1];
  const entry = args.find((arg) => arg.endsWith("/kairosd/main.js")) ?? (args.includes("--model-entry") && model?.endsWith("/kairos-term/main.js") ? model : null);
  if (entry) return dirname(dirname(entry));
  const path = args[0];
  return path.endsWith("/kairos-pty/kairos-pty") ? dirname(dirname(path)) : dirname(dirname(dirname(path)));
}

export function compareVersions(a, b) {
  const pa = a.split(/[.+-]/).map((part) => (/^\d+$/.test(part) ? Number(part) : part));
  const pb = b.split(/[.+-]/).map((part) => (/^\d+$/.test(part) ? Number(part) : part));
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    if (pa[i] === pb[i]) continue;
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    if (typeof pa[i] !== typeof pb[i]) return typeof pa[i] === "number" ? -1 : 1;
    return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The commands over injectable system seams, so tests never touch launchd.
 * system: { launchctl(args) -> {code,out}, lint(file) -> {code,out}, uid, kairos(args) -> {code,out}, processes() -> string }
 */
export function services({ layout, labels, agentsDir, system, waitMs = DRAIN_WAIT_MS, pollMs = 200 }) {
  const plistPath = (unit) => join(agentsDir, `${labels[unit]}.plist`);
  const target = (unit) => `gui/${system.uid}/${labels[unit]}`;

  function state(unit) {
    const printed = system.launchctl(["print", target(unit)]);
    if (printed.code !== 0) return { loaded: false, pid: null };
    const pid = /^\s*pid = (\d+)$/m.exec(printed.out);
    return { loaded: true, pid: pid ? Number(pid[1]) : null };
  }

  function writePlist(unit) {
    mkdirSync(agentsDir, { recursive: true });
    for (const dir of [layout.run, layout.logs]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = plistPath(unit);
    const temporary = `${file}.tmp-${process.pid}`;
    writeFileSync(temporary, servicePlist(unit, layout.rt, layout.support, labels), { mode: 0o644 });
    const lint = system.lint(temporary);
    if (lint.code !== 0) {
      rmSync(temporary, { force: true });
      throw new Error(`plutil rejected the ${unit} plist: ${lint.out}`);
    }
    renameSync(temporary, file);
  }

  function bootstrap(unit) {
    const result = system.launchctl(["bootstrap", `gui/${system.uid}`, plistPath(unit)]);
    if (result.code !== 0) throw new Error(`launchctl bootstrap ${labels[unit]} failed (${result.code}): ${result.out}`);
  }

  function bootout(unit) {
    if (!state(unit).loaded) return;
    const result = system.launchctl(["bootout", target(unit)]);
    if (result.code !== 0 && state(unit).loaded) throw new Error(`launchctl bootout ${labels[unit]} failed (${result.code}): ${result.out}`);
  }

  const namedRuntime = (unit) => (existsSync(plistPath(unit)) ? rtNamedBy(readFileSync(plistPath(unit), "utf8")) : null);

  /** Live sessions through this runtime's CLI, or null when kairosd does not answer. */
  function liveSessions() {
    const listed = system.kairos(["session", "list", "--all", "--json", "--support", layout.support]);
    if (listed.code === 5) return null;
    if (listed.code !== 0) throw new Error(`kairos session list failed (${listed.code}): ${listed.out}`);
    return JSON.parse(listed.out).sessions.filter((session) => !ENDED.has(session.state));
  }

  return {
    // Section 8 step 3: install missing units for this runtime and start kairosd.
    // An existing unit is never rewritten here; switching versions is activation's job (U4, U5).
    ensure() {
      const actions = {};
      for (const unit of UNITS) {
        const done = [];
        if (!existsSync(plistPath(unit))) {
          writePlist(unit);
          done.push("wrote plist");
        }
        const now = state(unit);
        if (!now.loaded) {
          bootstrap(unit);
          done.push("bootstrapped");
        } else if (unit === "coordinator" && !now.pid) {
          const kick = system.launchctl(["kickstart", target(unit)]);
          if (kick.code !== 0) throw new Error(`launchctl kickstart ${labels[unit]} failed (${kick.code}): ${kick.out}`);
          done.push("kickstarted");
        }
        actions[unit] = done.join(", ") || "unchanged";
      }
      return { labels, actions };
    },

    // U5 first: the host unit moves to this runtime only while no host runs.
    // U4: the coordinator unit moves to this runtime and restarts; nothing else does.
    activate() {
      const host = state("host");
      let hostAction;
      if (host.pid) {
        hostAction = `deferred: host pid ${host.pid} still runs ${namedRuntime("host")}`;
      } else {
        bootout("host");
        writePlist("host");
        bootstrap("host");
        hostAction = "rewritten";
      }
      bootout("coordinator");
      writePlist("coordinator");
      bootstrap("coordinator");
      return { labels, coordinator: "rewritten and restarted", host: hostAction };
    },

    status() {
      const units = {};
      for (const unit of UNITS) {
        units[unit] = { label: labels[unit], plist: existsSync(plistPath(unit)) ? plistPath(unit) : null, rt: namedRuntime(unit), ...state(unit) };
      }
      return { units };
    },

    // Section 6.4: refuse with live sessions unless --drain; a refusal changes
    // nothing. --drain ends sessions through kairosd while it is up, then stops
    // kairosd, then removes both units. User data under <support> is kept.
    async remove({ drain = false } = {}) {
      let live = liveSessions();
      const host = state("host");
      if (live === null && host.pid) {
        return { refused: true, reason: `kairosd does not answer and host pid ${host.pid} runs; sessions cannot be counted or drained. Run kairos-services ensure, then retry` };
      }
      live ??= [];
      if (live.length > 0 && !drain) {
        return { refused: true, reason: `${live.length} live session(s); rerun with --drain to end them`, sessions: live.map((s) => ({ session_id: s.session_id, state: s.state })) };
      }
      const drained = [];
      for (const session of live) {
        const ended = system.kairos(["session", "terminate", session.session_id, "--json", "--support", layout.support]);
        drained.push({ session_id: session.session_id, exit: ended.code });
      }
      for (const deadline = Date.now() + waitMs; live.length > 0 && Date.now() < deadline; ) {
        await sleep(pollMs);
        live = liveSessions() ?? [];
      }
      if (live.length > 0) throw new Error(`${live.length} session(s) still live ${waitMs} ms after terminate; no unit was removed`);
      bootout("coordinator");
      bootout("host");
      for (const unit of UNITS) rmSync(plistPath(unit), { force: true });
      return { refused: false, drained, removed: UNITS.map((unit) => labels[unit]), kept: layout.support };
    },

    // U6: delete an app runtime only when no unit names it, no process runs from
    // it, and it is not one of the two newest. CLI runtimes (cli-<commit>) belong
    // to scripts/install-cli.mjs and are never deleted here.
    gc() {
      const versions = readdirSync(layout.runtimeDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => entry.name);
      const app = versions.filter((name) => !name.startsWith("cli-")).sort(compareVersions);
      const newest = new Set(app.slice(-2));
      const named = new Set(UNITS.map(namedRuntime).filter(Boolean));
      const commands = system.processes();
      const decisions = {};
      for (const version of versions) {
        const rt = join(layout.runtimeDir, version);
        const reasons = [];
        if (version.startsWith("cli-")) reasons.push("CLI-installed runtime");
        if (newest.has(version)) reasons.push("one of the two newest");
        if (named.has(rt)) reasons.push("named by a unit");
        if (commands.includes(`${rt}/`)) reasons.push("a process runs from it");
        if (reasons.length === 0) {
          rmSync(rt, { recursive: true, force: true });
          decisions[version] = "deleted";
        } else {
          decisions[version] = `kept: ${reasons.join(", ")}`;
        }
      }
      return { decisions };
    },
  };
}

function run(command, args, timeout = 10_000) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout });
  return { code: result.error ? -1 : result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? result.error.message : ""}`.trim() };
}

export async function main(argv, scriptPath = fileURLToPath(import.meta.url), env = process.env) {
  if (process.platform !== "darwin") throw new Error("kairos-services is macOS-only in Phase 0; other units are Phase P: P.5");
  const layout = layoutOf(scriptPath);
  const labels = labelsForLayout(layout, env);
  const system = {
    uid: process.getuid(),
    launchctl: (args) => run("/bin/launchctl", args),
    lint: (file) => run("/usr/bin/plutil", ["-lint", file]),
    kairos: (args) => run(join(layout.rt, "bin", "kairos"), args, 30_000),
    processes: () => run("/bin/ps", ["-axww", "-o", "command="]).out,
  };
  const commands = services({ layout, labels, agentsDir: join(homedir(), "Library", "LaunchAgents"), system });
  const [command, ...flags] = argv;
  switch (command) {
    case "ensure": return commands.ensure();
    case "activate": return commands.activate();
    case "status": return commands.status();
    case "remove": return commands.remove({ drain: flags.includes("--drain") });
    case "gc": return commands.gc();
    default: throw new Error("usage: kairos-services ensure|activate|status|remove [--drain]|gc");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (result) => {
      process.stdout.write(`${JSON.stringify({ ok: !result.refused, ...result })}\n`);
      process.exitCode = result.refused ? 3 : 0;
    },
    (error) => {
      process.stdout.write(`${JSON.stringify({ ok: false, refused: error instanceof Refusal, error: error.message })}\n`);
      process.exitCode = error instanceof Refusal ? 3 : 1;
    },
  );
}
