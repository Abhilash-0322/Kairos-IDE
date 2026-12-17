#!/usr/bin/env node
// R2 budget suite runner (KAI-117, outline 4.4): runs the §5.2 harness plan
// (benchmarks/budget/plan.json) one entry at a time, each harness writing its
// own result.v1 file, then runs the evaluator (evaluate.mjs).
//
// The plan is split into parts that each fit one heavy invocation (capMin).
// A part runs inside the Mac16,8 quiet preflight, as benchmarks/budget/README.md
// requires: the runner re-executes itself under
//   python3 benchmarks/preflight/mac_quiet_preflight.py --report <file> -- ...
// Preflight reports, run logs, and evaluations go to .ci-local/budget-suite/,
// never benchmarks/results/.
//
// Usage:
//   node benchmarks/budget/suite.mjs --plan [--part <n>]
//   node benchmarks/budget/suite.mjs --run --part <n> [--only <row|entry>] [--dry-run] [--no-preflight | --record-preflight]
//
// --record-preflight (KAI-117 decision, 2026-12-02): runs the quiet preflight before and after
// the part without letting it refuse, and stamps every result the part writes with
// labels.quietState ("quiet" only when both checks passed, otherwise "busy"), the failed check
// IDs (never their observed values), and the pre-check report's SHA-256. A full preflight run
// stamps "quiet"; --no-preflight stamps "unchecked". Reports show busy results as night runs
// on a busy machine, never as quiet-window evidence.
// Exit: the evaluator's code (1 on regression or an invalid result); 1 when a
// harness crashed, timed out, or wrote no result; 2 on a usage error; the
// preflight's own 1, 2, or 3 when it refused the machine or voided the run.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { headCommit, REPO_ROOT } from "./lib/common.mjs";

export const PLAN_PATH = join(REPO_ROOT, "benchmarks/budget/plan.json");
const SELF = fileURLToPath(import.meta.url);
const EVALUATE = join(REPO_ROOT, "benchmarks/budget/evaluate.mjs");
const PREFLIGHT = join(REPO_ROOT, "benchmarks/preflight/mac_quiet_preflight.py");
export const LOG_DIR = join(REPO_ROOT, ".ci-local/budget-suite");

const NEEDS = {
  "kairos-pty-release": { check: () => existsSync(join(REPO_ROOT, "target/release/kairos-pty")), hint: "target/release/kairos-pty is missing: cargo build --release --locked -p kairos-pty (through pnpm run heavy) before the quiet window" },
  build: { check: () => true, hint: "pnpm install --frozen-lockfile && pnpm run build before the quiet window" },
};

export function loadPlan(path = PLAN_PATH) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Part number -> its entries, in plan order. Manual entries are not in any part. */
export function partsOf(plan) {
  const parts = new Map();
  for (const entry of plan.entries) {
    if (entry.manual) continue;
    if (!parts.has(entry.part)) parts.set(entry.part, []);
    parts.get(entry.part).push(entry);
  }
  return new Map([...parts.entries()].sort(([a], [b]) => a - b));
}

export const expectedOf = (entries) => entries.reduce((sum, e) => sum + e.expectedMin, 0);

/** Problems that make the plan unusable; [] when it is sound. */
export function validatePlan(plan) {
  const problems = [];
  const ids = new Set();
  for (const entry of plan.entries) {
    if (ids.has(entry.id)) problems.push(`duplicate entry id ${entry.id}`);
    ids.add(entry.id);
    if (!entry.manual && !(Number.isInteger(entry.part) && entry.part >= 1)) problems.push(`${entry.id}: automated entries need a part >= 1`);
    if (!(entry.expectedMin > 0 && entry.timeoutMin >= entry.expectedMin)) problems.push(`${entry.id}: need 0 < expectedMin <= timeoutMin`);
    if (!Array.isArray(entry.argv) || entry.argv.length === 0) problems.push(`${entry.id}: argv is empty`);
    if (!entry.resultDir?.startsWith("benchmarks/results/")) problems.push(`${entry.id}: resultDir must be under benchmarks/results/`);
  }
  for (const [part, entries] of partsOf(plan)) {
    const total = expectedOf(entries) + plan.preflightOverheadMin;
    if (total > plan.capMin) problems.push(`part ${part} expects ${total} min with the preflight, over the ${plan.capMin}-minute cap`);
  }
  return problems;
}

/** Entries to run: one part, optionally narrowed to a row id or entry id. */
export function selectEntries(plan, { part = null, only = null } = {}) {
  let entries = plan.entries.filter((e) => !e.manual);
  if (part !== null) entries = entries.filter((e) => e.part === part);
  if (only) entries = entries.filter((e) => e.id === only || e.rows.includes(only));
  return entries;
}

/**
 * Resolves `{result:<suite>:<suffix>:<ext>}` to the benchmarks/README.md result
 * path for that suite, the same base for every ext of one entry, and `node` to
 * the running Node (the pinned one when launched by absolute path).
 */
export function resolveArgv(argv, { commit, lane, recordedAt, exists = existsSync, node = process.execPath }) {
  const bases = new Map();
  const baseFor = (suite, suffix) => {
    const key = `${suite}:${suffix}`;
    if (!bases.has(key)) {
      let base = join("benchmarks/results", suite, `${recordedAt.slice(0, 10)}-${lane}-${commit.slice(0, 7)}-${suffix}`);
      if (["json", "md"].some((ext) => exists(join(REPO_ROOT, `${base}.${ext}`)))) base += `-${recordedAt.slice(11, 19).replaceAll(":", "")}`;
      bases.set(key, base);
    }
    return bases.get(key);
  };
  return argv.map((arg, i) => {
    if (i === 0 && arg === "node") return node;
    return arg.replace(/\{result:([a-z0-9-]+):([a-z0-9-]+):([a-z]+)\}/g, (_, suite, suffix, ext) => `${baseFor(suite, suffix)}.${ext}`);
  });
}

const quote = (arg) => (/^[\w./:=@,+-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`);
export const commandLine = (argv, env = {}) => [...Object.entries(env).map(([k, v]) => `${k}=${quote(v)}`), ...argv.map(quote)].join(" ");

export function formatPlan(plan, { part = null } = {}) {
  const lines = [];
  const parts = partsOf(plan);
  let total = 0;
  for (const [n, entries] of parts) {
    if (part !== null && n !== part) continue;
    const expected = expectedOf(entries);
    total += expected + plan.preflightOverheadMin;
    lines.push(`Part ${n}: about ${expected + plan.preflightOverheadMin} min (${expected} min of harnesses + ${plan.preflightOverheadMin} min preflight), cap ${plan.capMin} min`);
    for (const e of entries) {
      lines.push(`  ${e.id.padEnd(14)} ${String(e.expectedMin).padStart(3)} min (timeout ${e.timeoutMin})  ${e.label}${e.expectedNote ? ` [${e.expectedNote}]` : ""}`);
      lines.push(`  ${"".padEnd(14)} ${commandLine(e.argv, e.env)}  -> ${e.resultDir}/`);
    }
    lines.push(`  heavy: pnpm run heavy --label "KAI-117 R2 part ${n}" -- "$PWD/node_modules/.bin/node" benchmarks/budget/suite.mjs --run --part ${n}`);
    lines.push("");
  }
  if (part === null) {
    const manual = plan.entries.filter((e) => e.manual);
    if (manual.length > 0) {
      lines.push("Manual (not in any part; benchmarks/budget/README.md):");
      for (const e of manual) lines.push(`  ${e.id.padEnd(20)} ${e.label}. ${e.manualNote}`);
      lines.push("");
    }
    lines.push(`Total: about ${total} min over ${parts.size} parts; run them one at a time, each in its own heavy invocation.`);
  }
  return lines.join("\n");
}

// The running harness's process group, so a signal to the suite reaches it (it runs detached).
let current = null;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    if (current) {
      try {
        process.kill(-current, signal);
      } catch {
        // already gone
      }
    }
    process.exit(128 + ({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 })[signal]);
  });
}

const listJson = (dir) => (existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(".json")) : []);

/** Runs one entry with its timeout; resolves { code, signal, timedOut, newFiles, seconds }. */
function runEntry(entry, argv) {
  const dir = join(REPO_ROOT, entry.resultDir);
  const before = new Set(listJson(dir));
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { cwd: REPO_ROOT, env: { ...process.env, ...entry.env }, stdio: "inherit", detached: true });
    current = child.pid ?? null;
    let timedOut = false;
    const kill = (signal) => {
      try {
        process.kill(-child.pid, signal);
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      console.error(`suite: ${entry.id} passed its ${entry.timeoutMin}-minute timeout; stopping it`);
      kill("SIGTERM");
      setTimeout(() => kill("SIGKILL"), 15_000).unref();
    }, entry.timeoutMin * 60_000);
    const finish = (code, signal) => {
      clearTimeout(timer);
      current = null;
      const newFiles = listJson(dir).filter((n) => !before.has(n)).map((n) => join(entry.resultDir, n));
      resolve({ code, signal, timedOut, newFiles, seconds: Math.round((Date.now() - started) / 1000) });
    };
    child.on("error", (error) => {
      console.error(`suite: cannot start ${entry.id}: ${error.message}`);
      finish(127, null);
    });
    child.on("close", finish);
  });
}

/** Runs one preflight check (no command) and summarizes it; never refuses. */
function recordPreflight(phase, report) {
  const done = spawnSync("python3", [PREFLIGHT, "--phase", phase, "--report", report], { cwd: REPO_ROOT, stdio: "inherit" });
  try {
    const bytes = readFileSync(report);
    const parsed = JSON.parse(bytes.toString("utf8"));
    const failed = (parsed.checks ?? []).filter((c) => c.status !== "pass").map((c) => String(c.id));
    return { quiet: done.status === 0 && failed.length === 0, failed, sha256: createHash("sha256").update(bytes).digest("hex") };
  } catch {
    return { quiet: false, failed: [`preflight-${phase}-unreadable`], sha256: null };
  }
}

/** Adds the machine's quiet state to result files the part wrote (labels are string-valued). */
export function stampQuietState(paths, labels) {
  for (const rel of paths) {
    const path = isAbsolute(rel) ? rel : join(REPO_ROOT, rel);
    try {
      const result = JSON.parse(readFileSync(path, "utf8"));
      result.labels = { ...result.labels, ...labels };
      writeFileSync(path, `${JSON.stringify(result, null, 2)}\n`);
    } catch (error) {
      console.error(`suite: cannot stamp ${rel}: ${error.message}`);
    }
  }
}

function stamp() {
  return new Date().toISOString().replaceAll(":", "").replace(/\.\d+Z$/, "Z");
}

function parseCli(argv) {
  const options = { plan: false, run: false, part: null, only: null, dryRun: false, noPreflight: false, recordPreflight: false, insidePreflight: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--plan") options.plan = true;
    else if (flag === "--run") options.run = true;
    else if (flag === "--dry-run") options.dryRun = true;
    else if (flag === "--no-preflight") options.noPreflight = true;
    else if (flag === "--record-preflight") options.recordPreflight = true;
    else if (flag === "--inside-preflight") options.insidePreflight = true;
    else if (flag === "--part" || flag === "--only") {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`${flag} needs a value`);
      i += 1;
      if (flag === "--part") {
        options.part = Number(value);
        if (!Number.isInteger(options.part) || options.part < 1) throw new Error(`--part must be a part number, got "${value}"`);
      } else options.only = value;
    } else throw new Error(`unknown argument ${flag}`);
  }
  if (options.plan === options.run) throw new Error("give exactly one of --plan or --run");
  if (options.noPreflight && options.recordPreflight) throw new Error("give at most one of --no-preflight and --record-preflight");
  return options;
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseCli(argv);
  const plan = loadPlan();
  const problems = validatePlan(plan);
  if (problems.length > 0) throw new Error(`plan.json is unusable:\n  ${problems.join("\n  ")}`);
  if (options.plan) {
    if (options.part !== null && !partsOf(plan).has(options.part)) throw new Error(`no part ${options.part}; parts are ${[...partsOf(plan).keys()].join(", ")}`);
    console.log(formatPlan(plan, { part: options.part }));
    return 0;
  }
  const entries = selectEntries(plan, options);
  if (entries.length === 0) throw new Error("nothing selected; see --plan");
  const expected = expectedOf(entries) + plan.preflightOverheadMin;
  if (expected > plan.capMin) {
    throw new Error(`the selection expects ${expected} min, over the ${plan.capMin}-minute heavy cap; run --part ${[...partsOf(plan).keys()].join(", --part ")} one at a time`);
  }
  const tag = `${stamp()}-${options.part !== null ? `part${options.part}` : "all"}${options.only ? `-${options.only}` : ""}`;
  const ctx = { commit: headCommit(), lane: process.env.KAIROS_LANE || "local", recordedAt: new Date().toISOString() };
  const missing = [...new Set(entries.flatMap((e) => e.needs ?? []))].filter((need) => !NEEDS[need]?.check());

  if (options.dryRun) {
    console.log(`Dry run (${expected} min expected; nothing runs, nothing is written).`);
    if (!options.noPreflight) console.log(`preflight: python3 ${PREFLIGHT} --report ${join(LOG_DIR, `${tag}-preflight.json`)} -- <this command>`);
    for (const e of entries) console.log(`  ${e.id}: ${commandLine(resolveArgv(e.argv, ctx), e.env)}  (timeout ${e.timeoutMin} min)`);
    for (const need of missing) console.log(`  missing prerequisite: ${NEEDS[need].hint}`);
    console.log(`then: ${commandLine([process.execPath, EVALUATE])}`);
    const evaluation = spawnSync(process.execPath, [EVALUATE], { cwd: REPO_ROOT, stdio: "inherit" });
    return evaluation.status ?? 1;
  }

  if (missing.length > 0) {
    throw new Error(`missing prerequisites:\n  ${missing.map((need) => NEEDS[need].hint).join("\n  ")}`);
  }
  mkdirSync(LOG_DIR, { recursive: true });
  if (!options.insidePreflight && !options.noPreflight && !options.recordPreflight) {
    // The whole selection runs inside one preflight: a quiet check before, a re-check after (exit 3 voids it).
    const inner = [process.execPath, SELF, ...argv, "--inside-preflight"];
    const report = join(LOG_DIR, `${tag}-preflight.json`);
    console.log(`suite: ${commandLine(["python3", PREFLIGHT, "--report", report, "--", ...inner])}`);
    const done = spawnSync("python3", [PREFLIGHT, "--report", report, "--", ...inner], { cwd: REPO_ROOT, stdio: "inherit" });
    return done.status ?? 1;
  }
  if (options.noPreflight) console.error("suite: --no-preflight: these results are a dry run, never evidence (benchmarks/budget/README.md)");
  const pre = options.recordPreflight ? recordPreflight("pre", join(LOG_DIR, `${tag}-preflight.json`)) : null;
  if (pre !== null) console.error(`suite: --record-preflight: machine ${pre.quiet ? "quiet" : `busy (${pre.failed.join(", ")})`}; results are stamped, never refused`);

  const log = { tag, commit: ctx.commit, startedAt: new Date().toISOString(), part: options.part, only: options.only, entries: [] };
  let crashed = false;
  for (const entry of entries) {
    const argvResolved = resolveArgv(entry.argv, ctx);
    console.log(`\n== ${entry.id}: ${entry.label}\n   ${commandLine(argvResolved, entry.env)}`);
    const outcome = await runEntry(entry, argvResolved);
    // A gate harness exits 1 after writing a failing result; that is data. No result at all is a crash.
    const ok = !outcome.timedOut && outcome.newFiles.length > 0;
    crashed ||= !ok;
    log.entries.push({ id: entry.id, argv: argvResolved, env: entry.env ?? {}, ...outcome, ok });
    console.log(`== ${entry.id}: exit ${outcome.code ?? outcome.signal} in ${outcome.seconds} s; ${outcome.newFiles.length} result file(s)${ok ? "" : " -- NO VALID RUN"}`);
    writeFileSync(join(LOG_DIR, `${tag}-run.json`), `${JSON.stringify(log, null, 2)}\n`);
  }
  const written = log.entries.flatMap((e) => e.newFiles);
  if (pre !== null) {
    const post = recordPreflight("post", join(LOG_DIR, `${tag}-preflight-post.json`));
    const failed = [...new Set([...pre.failed, ...post.failed.map((id) => `post:${id}`)])];
    log.quietState = pre.quiet && post.quiet ? "quiet" : "busy";
    stampQuietState(written, { quietState: log.quietState, ...(failed.length > 0 ? { quietFailed: failed.join(",") } : {}), ...(pre.sha256 ? { preflightSha256: pre.sha256 } : {}) });
  } else {
    log.quietState = options.insidePreflight ? "quiet" : "unchecked";
    stampQuietState(written, { quietState: log.quietState });
  }
  const evaluationOut = join(LOG_DIR, `${tag}-evaluation.json`);
  const evaluation = spawnSync(process.execPath, [EVALUATE, "--out", evaluationOut], { cwd: REPO_ROOT, stdio: "inherit" });
  log.finishedAt = new Date().toISOString();
  log.evaluationExit = evaluation.status;
  log.evaluation = evaluationOut;
  writeFileSync(join(LOG_DIR, `${tag}-run.json`), `${JSON.stringify(log, null, 2)}\n`);
  if (crashed) {
    console.error("suite: at least one harness crashed, timed out, or wrote no result; see the run log");
    return 1;
  }
  return evaluation.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(2);
    },
  );
}
