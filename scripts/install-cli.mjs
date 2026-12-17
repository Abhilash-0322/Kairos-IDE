#!/usr/bin/env node
// Local macOS delivery from reviewed, clean, published main. Run under `pnpm run heavy`.
// Builds first, stages immutable real services, then activates isolated LaunchAgents.
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { createConnection } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fileManifest, LABELS, NODE_VERSION, servicePlist, signRuntime, stageBenchmarkResults, stageRuntime, syncStableExec, verifyManifest } from "./cli-runtime.mjs";

const run = (command, args, options = {}) => execFileSync(command, args, { encoding: "utf8", timeout: 30_000, ...options });
const REPO = fileURLToPath(new URL("..", import.meta.url));
export const USAGE = "Usage: pnpm --config.verify-deps-before-run=false run heavy --no-wait -- node scripts/install-cli.mjs --commit <reviewed-main-sha> [--bin-dir <directory>]\nRequires macOS, pinned Node, clean canonical main matching origin/main, and no running product PTY host.\n";

export function parseArgs(argv) {
  const options = { commit: null, binDir: join(homedir(), ".local", "bin"), help: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--help") options.help = true;
    else if (["--commit", "--bin-dir"].includes(argv[i]) && argv[i + 1] && !argv[i + 1].startsWith("--")) {
      const key = argv[i] === "--commit" ? "commit" : "binDir";
      options[key] = argv[++i];
    } else throw new Error(`Unknown or incomplete option ${argv[i]}`);
  }
  if (!options.help && !/^[a-f0-9]{40}$/.test(options.commit ?? "")) throw new Error("--commit must name the reviewed full main commit");
  options.binDir = resolve(options.binDir);
  return options;
}

export function verifySource(repo, expectedCommit, execute = run) {
  const git = (...args) => execute("git", ["-C", repo, ...args]).trim();
  const canonical = dirname(git("rev-parse", "--path-format=absolute", "--git-common-dir"));
  if (realpathSync(repo) !== realpathSync(canonical)) throw new Error("Shared installation requires the canonical checkout");
  if (git("symbolic-ref", "--short", "HEAD") !== "main") throw new Error("Shared installation requires main");
  if (git("status", "--porcelain").length) throw new Error("Canonical checkout is not clean");
  if (git("rev-parse", "HEAD") !== expectedCommit) throw new Error("Canonical HEAD differs from the reviewed commit");
  const remote = git("ls-remote", "--exit-code", "origin", "refs/heads/main").split(/\s+/)[0];
  if (remote !== expectedCommit || git("rev-parse", "refs/remotes/origin/main") !== expectedCommit) throw new Error("Remote main differs from the reviewed commit; fetch and review before installing");
  return { commit: expectedCommit, repository: realpathSync(repo), remoteMain: remote };
}

export function assertManagedLink(file, support) {
  let stat;
  try { stat = lstatSync(file); } catch (error) { if (error.code === "ENOENT") return; throw error; }
  if (!stat.isSymbolicLink()) throw new Error(`Refusing to replace an existing unmanaged command: ${file}`);
  const target = resolve(dirname(file), readlinkSync(file));
  const prefix = `${join(support, "runtime")}/`;
  if (!target.startsWith(prefix) || !target.endsWith("/bin/kairos")) throw new Error(`Command belongs to another installation: ${file}`);
}

export function rustArtifact(output, targetDirectory) {
  const artifacts = output.split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row.reason === "compiler-artifact" && row.target?.name === "kairos-pty" && row.target.kind.includes("bin") && row.executable);
  if (artifacts.length !== 1) throw new Error("Cargo must report exactly one kairos-pty executable");
  const executable = resolve(artifacts[0].executable);
  if (!executable.startsWith(`${resolve(targetDirectory)}/`)) throw new Error("Cargo executable is outside the requested build directory");
  return executable;
}

export const readinessArgs = (support) => ["session", "list", "--json", "--support", support, "--socket", join(support, "run/ksp.sock")];

// Callbacks keep the failure boundary testable without touching real LaunchAgents.
// Once new coordinator bootstrap begins, migrations may have run, so restoration
// of an older coordinator is deliberately forbidden.
// `exec` (KAI-113) moves the stable programs while both units are stopped and
// returns { restore() }, which recovery runs before the old plists come back.
export async function activateUnits({ previous, wasLoaded, state, stop, start, write, remove, noLiveHost, exec = () => null }) {
  let hostTouched = false, coordinatorMayHaveStarted = false, programs = null;
  const restoreFile = (unit) => previous[unit] === null ? remove(unit) : write(unit, previous[unit]);
  try {
    if (wasLoaded.coordinator) await stop("coordinator");
    await noLiveHost();
    hostTouched = true;
    if (state("host").loaded) await stop("host");
    programs = exec();
    write("host");
    start("host");
    write("coordinator");
    coordinatorMayHaveStarted = true;
    start("coordinator");
  } catch (error) {
    if (coordinatorMayHaveStarted) throw error;
    const recoveryErrors = [];
    const recover = async (work) => { try { await work(); } catch (failure) { recoveryErrors.push(failure.message); } };
    if (hostTouched) await recover(async () => {
      await noLiveHost();
      if (state("host").loaded) await stop("host");
      programs?.restore();
      restoreFile("host");
      if (wasLoaded.host) start("host");
    });
    await recover(() => {
      restoreFile("coordinator");
      if (wasLoaded.coordinator && !state("coordinator").loaded) start("coordinator");
    });
    if (recoveryErrors.length) throw new Error(`${error.message}; service restoration errors: ${recoveryErrors.join("; ")}`);
    throw error;
  }
}

function launchctl(args, required = true) {
  const result = spawnSync("/bin/launchctl", args, { encoding: "utf8", timeout: 10_000 });
  if (result.error) throw result.error;
  if (required && result.status !== 0) throw new Error(`launchctl ${args[0]} failed: ${(result.stderr || result.stdout).trim()}`);
  return result;
}

function loadedService(label) {
  const result = launchctl(["print", `gui/${process.getuid()}/${label}`], false);
  return { loaded: result.status === 0, pid: Number(/^\s*pid = (\d+)$/m.exec(result.stdout ?? "")?.[1] ?? 0), output: result.stdout };
}

// `launchctl bootout` returns before launchd has removed the job; a bootstrap of the
// same label meanwhile fails with error 5 (KAI-104, KAI-113). Wait until it is gone.
export async function waitUnloaded(state, timeoutMs = 30_000, pause = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms))) {
  for (const until = Date.now() + timeoutMs; state().loaded;) {
    if (Date.now() >= until) throw new Error(`launchd still holds the job ${timeoutMs} ms after bootout`);
    await pause(100);
  }
}

export function probeHostEndpoint(endpoint) {
  return new Promise((resolveProbe, reject) => {
    const connection = createConnection(endpoint);
    const finish = (error, live = false) => {
      clearTimeout(timer);
      connection.destroy();
      if (error) reject(error); else resolveProbe(live);
    };
    const timer = setTimeout(() => finish(new Error(`Cannot establish whether the product host is live at ${endpoint}`)), 1000);
    connection.once("connect", () => finish(null, true));
    connection.once("error", (error) => {
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") finish(null, false);
      else finish(error);
    });
  });
}

export async function assertNoLiveHost(support, host = loadedService(LABELS.host)) {
  if (host.pid) throw new Error(`PTY host ${host.pid} is running. Installation must wait for an approved drain; no live session was stopped.`);
  if (await probeHostEndpoint(join(support, "run/pty.sock"))) throw new Error("A direct or development PTY host is live on the product endpoint. Installation stopped without adopting or stopping it.");
}

export function writeAtomic(file, value, mode = 0o600, rename = renameSync) {
  const temporary = `${file}.tmp-${randomUUID()}`;
  const descriptor = openSync(temporary, "wx", mode);
  try {
    try { writeFileSync(descriptor, value); fsyncSync(descriptor); }
    finally { closeSync(descriptor); }
    rename(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export async function install({ commit, binDir }, repo = REPO) {
  if (process.platform !== "darwin") throw new Error("Local CLI installation currently supports macOS only");
  if (process.versions.node !== NODE_VERSION) throw new Error(`Run the installer with pinned Node ${NODE_VERSION}`);
  run("git", ["-C", repo, "fetch", "origin", "main"]);
  const source = verifySource(repo, commit);
  const support = join(homedir(), "Library", "Application Support", "Kairos");
  const runtime = join(support, "runtime", `cli-${commit}`);
  const command = join(binDir, "kairos");
  assertManagedLink(command, support);
  await assertNoLiveHost(support);
  mkdirSync(join(support, "runtime"), { recursive: true, mode: 0o700 });
  const lockPath = join(support, "cli-install.lock");
  const lock = openSync(lockPath, "wx", 0o600);
  const staging = join(support, "runtime", `.cli-${commit}-${randomUUID()}`);
  try {
    writeFileSync(lock, JSON.stringify({ pid: process.pid, commit, started: new Date().toISOString() }));
    let manifest;
    if (existsSync(runtime)) {
      manifest = JSON.parse(readFileSync(join(runtime, "manifest.json"), "utf8"));
      if (manifest.source_commit !== commit) throw new Error("Existing runtime has different source provenance");
      verifyManifest(runtime, manifest);
    } else {
      run("pnpm", ["--config.verify-deps-before-run=false", "exec", "tsc", "-b", "--force"], { cwd: repo, stdio: "inherit", timeout: 20 * 60_000 });
      // The remote gateway's phone app (M12, KAI-094) is a Vite build that tsc does not produce.
      run("pnpm", ["--config.verify-deps-before-run=false", "--filter", "@kairos/remote-web", "run", "build:web"], { cwd: repo, stdio: "inherit", timeout: 10 * 60_000 });
      const rustTarget = /^host: (\S+)$/m.exec(run("rustc", ["-vV"]))?.[1];
      if (!rustTarget || !rustTarget.endsWith("-apple-darwin")) throw new Error("Rust host target is not macOS");
      const targetDirectory = join(repo, "target", "cli-install");
      const cargoOutput = run("cargo", ["build", "--release", "--locked", "-p", "kairos-pty", "--target", rustTarget, "--target-dir", targetDirectory, "--message-format=json-render-diagnostics"], { cwd: repo, stdio: ["ignore", "pipe", "inherit"], timeout: 20 * 60_000, maxBuffer: 32 * 1024 * 1024 });
      const host = rustArtifact(cargoOutput, targetDirectory);
      verifySource(repo, commit);
      const metadata = stageRuntime({ repo, out: staging, runtime, commit, host });
      stageBenchmarkResults(repo, staging); // KAI-117: M11 reports read the installed commit's results
      const signed = signRuntime(staging, repo);
      manifest = { ...metadata, signed, files: fileManifest(staging) };
      writeFileSync(join(staging, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
      verifyManifest(staging, manifest);
      // Prove the production graph loads before any service or command changes.
      run(join(staging, "node/bin/node"), [join(staging, "apps/cli/dist/main.js"), "--help"]);
      run(join(staging, "node/bin/node"), [join(staging, "kairosd/main.js"), "--version"]);
      renameSync(staging, runtime);
    }
    verifySource(repo, commit);
    await assertNoLiveHost(support);
    const units = join(homedir(), "Library", "LaunchAgents");
    for (const directory of [units, join(support, "run"), join(support, "logs"), binDir]) mkdirSync(directory, { recursive: true, mode: 0o700 });
    const previous = {};
    for (const unit of ["host", "coordinator"]) {
      const file = join(units, `${LABELS[unit]}.plist`);
      previous[unit] = existsSync(file) ? readFileSync(file, "utf8") : null;
    }
    const wasLoaded = Object.fromEntries(Object.entries(LABELS).map(([unit, label]) => [unit, loadedService(label).loaded]));
    for (const unit of ["host", "coordinator"]) if (wasLoaded[unit] && previous[unit] === null) throw new Error(`Cannot safely replace loaded ${unit} without its existing plist`);
    const planned = Object.fromEntries(Object.keys(LABELS).map((unit) => [unit, servicePlist(unit, runtime, support, LABELS, { stable: true })]));
    // Validate both complete files before stopping anything.
    for (const unit of ["host", "coordinator"]) {
      const probe = join(support, "run", `cli-plist-${unit}-${randomUUID()}.plist`);
      try { writeFileSync(probe, planned[unit], { flag: "wx", mode: 0o600 }); run("/usr/bin/plutil", ["-lint", probe]); }
      finally { rmSync(probe, { force: true }); }
    }
    // Keep recovery evidence even if launchd or readiness fails after activation.
    const receiptPath = join(support, `cli-install-${commit}-${Date.now()}.json`);
    const receipt = { source, runtime, command, status: "activating", previousPlists: previous, started: new Date().toISOString() };
    writeAtomic(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    let programs = null;
    try {
      await activateUnits({
        previous, wasLoaded, noLiveHost: () => assertNoLiveHost(support),
        exec: () => {
          programs = syncStableExec(runtime, support);
          Object.assign(receipt, { stablePrograms: programs.changes });
          writeAtomic(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
          return programs;
        },
        state: (unit) => loadedService(LABELS[unit]),
        stop: async (unit) => {
          launchctl(["bootout", `gui/${process.getuid()}/${LABELS[unit]}`]);
          await waitUnloaded(() => loadedService(LABELS[unit]));
        },
        start: (unit) => launchctl(["bootstrap", `gui/${process.getuid()}`, join(units, `${LABELS[unit]}.plist`)]),
        write: (unit, content = planned[unit]) => writeAtomic(join(units, `${LABELS[unit]}.plist`), content, 0o644),
        remove: (unit) => rmSync(join(units, `${LABELS[unit]}.plist`), { force: true }),
      });
      const until = Date.now() + 20_000;
      let ready = false;
      while (Date.now() < until) {
        const probe = spawnSync(join(runtime, "bin/kairos"), readinessArgs(support), { encoding: "utf8", timeout: 1500 });
        if (!probe.error && probe.status === 0) { JSON.parse(probe.stdout); ready = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!ready) throw new Error(`Installed coordinator did not become ready; see ${join(support, "logs")}`);
      const service = loadedService(LABELS.coordinator);
      if (!service.pid || !service.output.includes(join(runtime, "kairosd/main.js"))) throw new Error("Coordinator process does not match the installed runtime");
      assertManagedLink(command, support);
      const temporary = `${command}.tmp-${process.pid}`;
      symlinkSync(join(runtime, "bin/kairos"), temporary);
      renameSync(temporary, command);
      run(command, ["--help"]);
      programs?.commit();
      Object.assign(receipt, { status: "installed", coordinatorPid: service.pid, finished: new Date().toISOString(), manifest: join(runtime, "manifest.json") });
      writeAtomic(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
      return { status: "installed", command, runtime, coordinatorPid: service.pid, commit, receipt: receiptPath, pathContainsBin: (process.env.PATH ?? "").split(":").includes(binDir) };
    } catch (error) {
      Object.assign(receipt, { status: "activation-failed", error: error.message, finished: new Date().toISOString() });
      writeAtomic(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
      throw error;
    }
  } finally {
    // Only this invocation's unfinished staging directory and lock are removed.
    rmSync(staging, { recursive: true, force: true });
    closeSync(lock);
    rmSync(lockPath);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) process.stdout.write(USAGE);
    else process.stdout.write(`${JSON.stringify(await install(options), null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`kairos install: ${error.message}\n`);
    process.exitCode = 1;
  }
}
