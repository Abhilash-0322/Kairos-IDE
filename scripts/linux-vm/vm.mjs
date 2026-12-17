#!/usr/bin/env node
// KAI-120: nightly Linux install and functionality runs in a local Lima VM
// (Ubuntu 24.04 arm64). README.md in this folder explains the design.
//
//   node scripts/linux-vm/vm.mjs preflight              disk, tools, window; changes nothing
//   node scripts/linux-vm/vm.mjs nightly [--sha <main sha>] [--tier install|full] [--only a,b] [--dry-run]
//   node scripts/linux-vm/vm.mjs report --run <run id>  rewrite the result, summary and findings
//   node scripts/linux-vm/vm.mjs status [--run <run id>]
//   node scripts/linux-vm/vm.mjs hold --holder <name> --why <text> --until <ISO time>
//   node scripts/linux-vm/vm.mjs release --holder <name>
//
// `nightly` runs each step as its own `pnpm run heavy` job; inside it,
// `vm.mjs step <name> --run <id>` checks the night window and the host disk
// guard, logs its expected end, and runs `vm.mjs _do <name>` under a hard cap.
// `nightly` itself is not a CI script and never runs inside `heavy`.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultCacheDir, runCapped } from "../ci-guard.mjs";
import {
  blockedBy, expectedEnd, gib, GIB, heldReason, HOST_RESERVE_BYTES, INSTANCE, isNight, LANE, resultFile, runIdFor, selectSteps, startCheck, stepNamed, STEPS, verdict,
} from "./plan.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const SELF = fileURLToPath(import.meta.url);
const RUNS = join(defaultCacheDir(), "linux-vm", "runs");
const RESULTS = join(REPO, "benchmarks", "results", "linux-vm");
const EVIDENCE = process.env.KAIROS_LINUX_VM_EVIDENCE ?? join(homedir(), "Library", "Application Support", "ECC Focus Queue", "tasks", "KAI-120", "evidence", "linux-vm");
const REFUSED = 75;
/** Keeps other runs off the VM while someone uses it. The holder sets KAIROS_LINUX_VM_HOLDER to its own name. */
const HOLD = process.env.KAIROS_LINUX_VM_HOLD_FILE ?? join(defaultCacheDir(), "linux-vm", "hold.json");

// ---------- small helpers ----------

function parseFlags(argv) {
  const flags = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run" || arg === "--fresh") flags[arg.slice(2)] = true;
    else if (arg.startsWith("--")) {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      flags[arg.slice(2)] = value;
      i += 1;
    } else flags._.push(arg);
  }
  return flags;
}

function hostFree() {
  const stats = statfsSync("/");
  return stats.bavail * stats.bsize;
}

function sh(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
  if (options.check !== false && (result.error || result.status !== 0)) {
    throw new Error(`${command} ${args.join(" ")} failed (${result.error?.message ?? `exit ${result.status}`}): ${(result.stderr ?? "").trim().slice(-2000)}`);
  }
  return result;
}

const stamp = () => new Date().toISOString();
const local = (date) => date.toLocaleString("sv-SE", { hour12: false }).slice(0, 16);

function fqLog(text) {
  const task = process.env.FOCUS_QUEUE_TASK_ID;
  const agent = process.env.FOCUS_QUEUE_SUBTASK_ID;
  if (!task || !agent) return;
  spawnSync("focus-queue-session", ["log", task, agent, text], { stdio: "ignore", timeout: 15_000 });
}

// ---------- the hold ----------

function readHold() {
  if (!existsSync(HOLD)) return null;
  try {
    return JSON.parse(readFileSync(HOLD, "utf8")) ?? {};
  } catch {
    return {};
  }
}

function refusedByHold(holder = process.env.KAIROS_LINUX_VM_HOLDER ?? null) {
  const reason = heldReason(readHold(), { holder });
  if (reason !== null) console.error(`linux-vm: refused: ${reason}. (${HOLD})`);
  return reason !== null;
}

function holdCommand(flags) {
  if (!flags.holder || !flags.why || Number.isNaN(new Date(flags.until ?? "").getTime())) throw new Error("hold needs --holder, --why and --until <ISO time>");
  if (refusedByHold(flags.holder)) return REFUSED;
  mkdirSync(dirname(HOLD), { recursive: true });
  writeFileSync(HOLD, `${JSON.stringify({ holder: flags.holder, why: flags.why, until: new Date(flags.until).toISOString() }, null, 2)}\n`);
  console.log(`linux-vm: held by ${flags.holder} until ${local(new Date(flags.until))}`);
  return 0;
}

function releaseCommand(flags) {
  if (refusedByHold(flags.holder ?? null)) return REFUSED;
  rmSync(HOLD, { force: true });
  console.log("linux-vm: no hold");
  return 0;
}

// ---------- run records ----------

const runDir = (runId) => join(RUNS, runId);
const runPath = (runId) => join(runDir(runId), "run.json");

function loadRun(runId) {
  if (!runId) throw new Error("--run <run id> is required");
  return JSON.parse(readFileSync(runPath(runId), "utf8"));
}

function saveRun(run) {
  const file = runPath(run.runId);
  writeFileSync(`${file}.tmp`, `${JSON.stringify(run, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}

function note(run, line) {
  const text = `${stamp()} ${line}\n`;
  appendFileSync(join(runDir(run.runId), "run.log"), text);
  process.stderr.write(`linux-vm: ${line}\n`);
}

// ---------- Lima ----------

function limaVersion() {
  const result = spawnSync("limactl", ["--version"], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim().replace(/^limactl version /, "") : null;
}

function instance() {
  const result = sh("limactl", ["list", "--json"], { check: false });
  if (result.status !== 0) return null;
  for (const line of result.stdout.split("\n").filter(Boolean)) {
    const row = JSON.parse(line);
    if (row.name === INSTANCE) return row;
  }
  return null;
}

/** Runs a bash script inside the guest as the Lima user; streams output. */
function guest(script, { input } = {}) {
  return spawnSync("limactl", ["shell", "--workdir", "/", INSTANCE, "--", "bash", "-lc", script], { stdio: [input === undefined ? "ignore" : "pipe", "inherit", "inherit"], input, encoding: "utf8" });
}

function pushHarness() {
  // Fresh copy of guest/ each step, so the guest always runs this commit's scripts.
  const tar = sh("tar", ["-C", HERE, "-cf", "-", "guest"], { encoding: "buffer" }).stdout;
  const result = spawnSync("limactl", ["shell", "--workdir", "/", INSTANCE, "--", "bash", "-c", "rm -rf ~/kvm-harness && mkdir -p ~/kvm-harness && tar -C ~/kvm-harness -xf -"], { input: tar });
  if (result.status !== 0) throw new Error(`cannot copy the harness into ${INSTANCE}: ${result.stderr}`);
}

function collect(run) {
  if (instance()?.status !== "Running") return;
  const out = spawnSync("limactl", ["shell", "--workdir", "/", INSTANCE, "--", "bash", "-c", `test -d ~/kvm-out/${run.runId} && tar -C ~/kvm-out/${run.runId} -cf - . || true`], { maxBuffer: 512 * 1024 * 1024 });
  if (out.status !== 0 || !out.stdout?.length) return;
  const dest = join(runDir(run.runId), "guest");
  mkdirSync(dest, { recursive: true });
  spawnSync("tar", ["-C", dest, "-xf", "-"], { input: out.stdout });
}

// ---------- step bodies (vm.mjs _do <step>) ----------

function guestStep(run, step, extra = "") {
  pushHarness();
  const env = `KVM_RUN=${run.runId} KVM_SHA=${run.sha} KVM_STEP=${step}`;
  const result = guest(`cd ~ && ${env} ${extra} bash ~/kvm-harness/guest/${step}.sh`);
  return result.status ?? 1;
}

const BODIES = {
  provision(run, flags) {
    const row = instance();
    if (row && flags.fresh) {
      console.log(`provision: --fresh: deleting ${INSTANCE}`);
      sh("limactl", ["delete", "--force", INSTANCE], { stdio: "inherit" });
    }
    const current = flags.fresh ? null : row;
    if (!current) {
      console.log(`provision: creating ${INSTANCE} from ${join(HERE, "lima.yaml")}`);
      sh("limactl", ["start", "--tty=false", `--name=${INSTANCE}`, join(HERE, "lima.yaml")], { stdio: "inherit" });
    } else if (current.status !== "Running") {
      console.log(`provision: starting ${INSTANCE} (was ${current.status})`);
      sh("limactl", ["start", "--tty=false", INSTANCE], { stdio: "inherit" });
    } else {
      console.log(`provision: ${INSTANCE} already running`);
    }
    return guestStep(run, "provision");
  },
  sync(run) {
    // The guest gets main from a bundle, so it needs no GitHub credentials.
    const bundle = join(runDir(run.runId), "kairos.bundle");
    sh("git", ["-C", REPO, "bundle", "create", bundle, "origin/main"], { stdio: "inherit" });
    const copy = spawnSync("limactl", ["shell", "--workdir", "/", INSTANCE, "--", "bash", "-c", "cat > /tmp/kairos.bundle"], { input: readFileSync(bundle) });
    rmSync(bundle, { force: true });
    if (copy.status !== 0) throw new Error("cannot copy the bundle into the guest");
    return guestStep(run, "sync");
  },
  toolchain: (run) => guestStep(run, "toolchain"),
  build: (run) => guestStep(run, "build"),
  install: (run) => guestStep(run, "install"),
  units: (run) => guestStep(run, "units"),
  "test-unit": (run) => guestStep(run, "test-unit"),
  "test-rust": (run) => guestStep(run, "test-rust"),
  "test-conformance": (run) => guestStep(run, "test-conformance"),
  "smoke-cli": (run) => guestStep(run, "smoke-cli"),
  "app-xvfb": (run) => guestStep(run, "app-xvfb"),
};

// ---------- commands ----------

async function stepCommand(name, flags) {
  const run = loadRun(flags.run);
  const step = stepNamed(name);
  const statuses = Object.fromEntries(Object.entries(run.steps).map(([key, row]) => [key, row.status]));
  const row = (run.steps[name] = { ...run.steps[name], status: "running" });
  const blocked = blockedBy(step, statuses);
  if (blocked) {
    Object.assign(row, { status: "blocked", reason: blocked });
    saveRun(run);
    note(run, `${name}: blocked, ${blocked}`);
    return 0;
  }
  const check = startCheck(step, { freeBytes: hostFree() });
  if (!check.ok) {
    Object.assign(row, { status: "refused", reason: check.reason });
    saveRun(run);
    note(run, `${name}: refused, ${check.reason}`);
    return REFUSED;
  }
  const start = new Date();
  const end = expectedEnd(start, step);
  Object.assign(row, { startedAt: start.toISOString(), expectedEnd: end.toISOString(), capMinutes: step.capMinutes, hostFreeGiBBefore: gib(hostFree()) });
  saveRun(run);
  const line = `KAI-120 linux-vm ${run.runId} step ${name} started ${local(start)}; expected end at most ${local(end)} (${step.capMinutes}-minute cap). ${step.what}.`;
  note(run, line);
  fqLog(line);

  const logs = join(runDir(run.runId), "logs");
  mkdirSync(logs, { recursive: true });
  const logFile = join(logs, `${name}.log`);
  writeFileSync(logFile, `# ${line}\n`);
  let child = null;
  let guarded = false;
  const watcher = setInterval(() => {
    if (hostFree() >= HOST_RESERVE_BYTES || guarded) return;
    guarded = true;
    appendFileSync(logFile, `\n# host disk guard: ${gib(hostFree())} GiB free is under ${gib(HOST_RESERVE_BYTES)} GiB; stopping ${INSTANCE}\n`);
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    spawnSync("limactl", ["stop", "--force", INSTANCE], { stdio: "ignore" });
  }, 15_000);
  const args = [SELF, "_do", name, "--run", run.runId, ...(flags.fresh ? ["--fresh"] : [])];
  const result = await runCapped(process.execPath, args, {
    cwd: REPO,
    capMs: step.capMinutes * 60_000,
    onSpawn: (spawned) => { child = spawned; },
    onData: (chunk) => appendFileSync(logFile, chunk),
  });
  clearInterval(watcher);
  if (result.timedOut) appendFileSync(logFile, `\n# killed at the ${step.capMinutes}-minute cap\n`);
  collect(run);

  const fresh = loadRun(run.runId);
  const status = guarded ? "disk-guard" : result.timedOut ? "timeout" : result.ok ? "pass" : "fail";
  fresh.steps[name] = { ...row, status, seconds: result.seconds, finishedAt: stamp(), log: `logs/${name}.log`, hostFreeGiBAfter: gib(hostFree()) };
  saveRun(fresh);
  note(fresh, `${name}: ${status} in ${result.seconds.toFixed(0)} s; host free ${gib(hostFree())} GiB`);
  return 0;
}

async function doCommand(name, flags) {
  const run = loadRun(flags.run);
  const body = BODIES[name];
  if (!body) throw new Error(`no body for step ${name}`);
  return body(run, flags);
}

function resolveSha(flags) {
  sh("git", ["-C", REPO, "fetch", "--quiet", "origin", "main"]);
  const sha = sh("git", ["-C", REPO, "rev-parse", "--verify", `${flags.sha ?? "origin/main"}^{commit}`]).stdout.trim();
  const onMain = spawnSync("git", ["-C", REPO, "merge-base", "--is-ancestor", sha, "origin/main"]);
  if (onMain.status !== 0) throw new Error(`${sha} is not on origin/main; the harness tests main only`);
  return sha;
}

async function nightlyCommand(flags) {
  const selected = selectSteps({ tier: flags.tier, only: flags.only });
  if (!flags["dry-run"] && !isNight()) {
    console.error(`linux-vm: refusing to start outside the night window (22:00 to 07:00); now ${local(new Date())}`);
    return REFUSED;
  }
  const sha = resolveSha(flags);
  const runId = runIdFor(sha);
  console.log(`linux-vm: run ${runId} on ${sha}; steps ${selected.join(", ")}`);
  if (flags["dry-run"]) {
    for (const name of selected) {
      const step = stepNamed(name);
      console.log(`  ${name.padEnd(17)} cap ${String(step.capMinutes).padStart(2)} min, +${step.growGiB} GiB, needs [${step.needs.join(", ")}]: ${step.what}`);
    }
    console.log(`host free ${gib(hostFree())} GiB; reserve ${gib(HOST_RESERVE_BYTES)} GiB; night now: ${isNight()}`);
    return 0;
  }
  mkdirSync(runDir(runId), { recursive: true });
  const run = { runId, sha, selected, steps: {}, startedAt: stamp(), limaVersion: limaVersion(), image: "ubuntu-24.04-minimal-cloudimg-arm64 release-20261105", hostFreeGiBStart: gib(hostFree()) };
  saveRun(run);
  note(run, `nightly start: ${selected.length} steps on ${sha}`);
  for (const name of selected) {
    const current = loadRun(runId);
    const statuses = Object.fromEntries(Object.entries(current.steps).map(([key, row]) => [key, row.status]));
    const blocked = blockedBy(stepNamed(name), statuses);
    if (blocked) {
      current.steps[name] = { status: "blocked", reason: blocked };
      saveRun(current);
      note(current, `${name}: blocked, ${blocked}`);
      continue;
    }
    if (!isNight()) {
      current.steps[name] = { status: "refused", reason: "night window closed before this step started" };
      saveRun(current);
      note(current, `${name}: refused, night window closed`);
      continue;
    }
    const heavy = spawnSync("pnpm", ["--config.verify-deps-before-run=false", "run", "heavy", "--label", `KAI-120 linux-vm ${runId} ${name}`, "--max-wait", "120", "--", process.execPath, SELF, "step", name, "--run", runId, ...(flags.fresh && name === "provision" ? ["--fresh"] : [])], { cwd: REPO, stdio: "inherit" });
    const after = loadRun(runId);
    if (!after.steps[name] || after.steps[name].status === "running") {
      after.steps[name] = { ...after.steps[name], status: "refused", reason: `heavy exited ${heavy.status ?? heavy.signal} before the step recorded a result` };
      saveRun(after);
    }
  }
  const done = loadRun(runId);
  done.finishedAt = stamp();
  done.hostFreeGiBEnd = gib(hostFree());
  saveRun(done);
  note(done, `nightly end: ${verdict(done)}`);
  return reportCommand({ run: runId });
}

/** Lines of interest from a step log, for a finding. */
function failureLines(text) {
  return text.split("\n").filter((line) => /^not ok |^# (fail|cancelled) [1-9]|error(\[E\d+\])?:|FAIL|panicked|E_[A-Z_]+|refus/i.test(line)).slice(0, 40);
}

function reportCommand(flags) {
  const run = loadRun(flags.run);
  const dir = runDir(run.runId);
  const day = run.runId.slice(0, 10);
  const short = run.sha.slice(0, 7);
  const systemFile = join(dir, "guest", "build", "system.json");
  const out = join(EVIDENCE, run.runId);
  mkdirSync(join(out, "findings"), { recursive: true });

  let resultPath = null;
  if (existsSync(systemFile)) {
    mkdirSync(RESULTS, { recursive: true });
    resultPath = join(RESULTS, `${day}-${LANE}-${short}-${run.runId.slice(-6)}.json`);
    writeFileSync(resultPath, `${JSON.stringify(resultFile(run, JSON.parse(readFileSync(systemFile, "utf8"))), null, 2)}\n`);
  }

  const rows = run.selected.map((name) => {
    const row = run.steps[name] ?? { status: "not-run" };
    return `| ${name} | ${row.status} | ${row.seconds ? row.seconds.toFixed(0) : ""} | ${row.reason ?? ""} |`;
  });
  const findings = [];
  for (const name of run.selected) {
    const row = run.steps[name];
    if (!row || ["blocked", "not-run"].includes(row.status)) continue;
    const log = join(dir, "logs", `${name}.log`);
    const text = existsSync(log) ? readFileSync(log, "utf8") : "";
    const guestDir = join(dir, "guest", name);
    const guestFindings = existsSync(join(guestDir, "findings.md")) ? readFileSync(join(guestDir, "findings.md"), "utf8") : "";
    // A passing step still files its gap checks (known product gaps it worked around).
    if (row.status === "pass" && !guestFindings.trim()) continue;
    const id = `${run.runId}-${name}`;
    const body = [
      `# Finding ${id}`,
      "",
      `- **Step:** ${name} (${stepNamed(name).what})`,
      `- **Status:** ${row.status}${row.reason ? `: ${row.reason}` : ""}`,
      `- **Commit:** ${run.sha}`,
      `- **Lane:** ${LANE} (Lima ${run.limaVersion}, vz); x64 untested`,
      `- **Host log:** ${log}`,
      `- **Guest logs:** ${guestDir}`,
      "",
      guestFindings ? `## Guest checks\n\n${guestFindings.trim()}\n` : "",
      "## Failure lines",
      "",
      "```",
      ...failureLines(text),
      "```",
      "",
      "Owner and fix: see the run summary's findings table.",
      "",
    ].join("\n");
    writeFileSync(join(out, "findings", `${name}.md`), body);
    findings.push(`- [${name}](findings/${name}.md): ${row.status}${row.reason ? `, ${row.reason}` : ""}`);
  }
  const summary = [
    `# Linux VM run ${run.runId}`,
    "",
    `- **Commit:** ${run.sha}`,
    `- **Verdict:** ${verdict(run)}`,
    `- **Lane:** ${LANE}; image ${run.image}; Lima ${run.limaVersion}`,
    `- **Host free disk:** ${run.hostFreeGiBStart} GiB at start, ${run.hostFreeGiBEnd ?? "?"} GiB at end (reserve ${gib(HOST_RESERVE_BYTES)} GiB)`,
    `- **Result file:** ${resultPath ? resultPath.replace(`${REPO}/`, "") : "none (the guest never produced system.json)"}`,
    `- **Raw logs:** ${dir}`,
    "",
    "| Step | Status | Seconds | Note |",
    "|---|---|---|---|",
    ...rows,
    "",
    "## Findings",
    "",
    ...(findings.length ? findings : ["None."]),
    "",
  ].join("\n");
  writeFileSync(join(out, "summary.md"), summary);
  // Small logs travel with the evidence; large ones stay in the run folder.
  const logs = join(dir, "logs");
  if (existsSync(logs)) {
    mkdirSync(join(out, "logs"), { recursive: true });
    for (const file of readdirSync(logs)) {
      const text = readFileSync(join(logs, file), "utf8");
      writeFileSync(join(out, "logs", file), text.length > 2_000_000 ? `# truncated to the last 2 MB; full log: ${join(logs, file)}\n${text.slice(-2_000_000)}` : text);
    }
  }
  console.log(summary);
  console.log(`evidence: ${out}`);
  return 0;
}

function preflightCommand() {
  const free = hostFree();
  const full = STEPS.reduce((sum, step) => sum + step.growGiB, 0);
  const row = instance();
  console.log(`host free: ${gib(free)} GiB on /; reserve ${gib(HOST_RESERVE_BYTES)} GiB; full-run worst-case growth ${full.toFixed(1)} GiB => ${free - full * GIB >= HOST_RESERVE_BYTES ? "fits" : "DOES NOT FIT"}`);
  console.log(`limactl: ${limaVersion() ?? "missing (brew install lima)"}`);
  console.log(`instance ${INSTANCE}: ${row ? `${row.status}, disk ${row.disk ?? "?"} bytes` : "not created"}`);
  console.log(`night window open now: ${isNight()} (${local(new Date())})`);
  console.log(`runs: ${RUNS}`);
  console.log(`evidence: ${EVIDENCE}`);
  return 0;
}

function statusCommand(flags) {
  const ids = existsSync(RUNS) ? readdirSync(RUNS).sort() : [];
  const id = flags.run ?? ids.at(-1);
  if (!id) {
    console.log("no runs yet");
    return 0;
  }
  const run = loadRun(id);
  console.log(`${run.runId} on ${run.sha}: ${verdict(run)}`);
  for (const name of run.selected) console.log(`  ${name.padEnd(17)} ${run.steps[name]?.status ?? "not-run"} ${run.steps[name]?.reason ?? ""}`);
  return 0;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);
  if (["preflight", "nightly", "step"].includes(command) && refusedByHold()) return REFUSED;
  switch (command) {
    case "preflight": return preflightCommand();
    case "nightly": return nightlyCommand(flags);
    case "step": return stepCommand(flags._[0], flags);
    case "_do": return doCommand(flags._[0], flags);
    case "report": return reportCommand(flags);
    case "status": return statusCommand(flags);
    case "hold": return holdCommand(flags);
    case "release": return releaseCommand(flags);
    default:
      console.error("usage: vm.mjs preflight | nightly [--sha S] [--tier install|full] [--only a,b] [--fresh] [--dry-run] | report --run ID | status [--run ID] | hold --holder H --why W --until T | release --holder H");
      return 2;
  }
}

if (process.argv[1] === SELF) {
  main().then((code) => process.exit(code ?? 0), (error) => {
    console.error(`linux-vm: ${error.stack ?? error.message}`);
    process.exit(1);
  });
}

export { failureLines };
