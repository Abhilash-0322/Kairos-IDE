#!/usr/bin/env node
// R1 token-usage harness (MVP row R1, M11 section 7.1, outline 4.3). Emits one result.v1 with
// suite "token-usage": per-fixture estimated (chars/4) vs provider-reported tokens, Kairos's own
// per-launch context overhead, and cache hit rates, with commit, platform and variance.
//
//   node benchmarks/tokens/r1.mjs [--out <file> | --commit-result] [--lane local] [--repeats 3] [--x 800]
//                                 [--store <kairos.db>] [--transcripts <home>] [--since-days 30]
//
// Fixtures: the KAI-009 launch scenarios (empty, typical, saturated: estimates only) and the
// counts-only provider transcripts in fixtures/r1 (provider-reported, through the M10 section 13.1
// scan), each paired with its launch's counts. --store and --transcripts add the operator's real
// local data (labels.source "local-store"): read-only, counts only, no IDs in the result.
// Token counts are deterministic, so fixture repeats must agree exactly (variance "none"); the
// local transcript scan is timed, and its repeats give the variance (cv).

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { collectSystemInfo, digestFixtures } from "../result-schema/system-info.mjs";
import { validateResult } from "../result-schema/validate.mjs";
import { loadWorld } from "../scoped-data/lib/corpus.mjs";
import { factPools, loadManifest, loadSplit } from "../scoped-data/run.mjs";
import { DEFAULT_X, loadObservedSizes, runAllScenarios } from "./scenarios.mjs";

// @kairos/analytics is not a dependency of this workspace; its built output is the export map's target.
const analytics = await import(new URL("../../packages/analytics/dist/index.js", import.meta.url).href);
const { ESTIMATE_METHOD, EVENT_SESSION_TOTALS_SQL, estimateTokens, reconcileTranscriptUsage, scanClaudeTranscripts, scanCodexSessions } = analytics;

export const SUITE = "token-usage";
/** B1's X: master plan §5.2 Scoped data row, provisional 800. A label, never changed here. */
export const X_TOKENS_TARGET = DEFAULT_X;
export const FIXTURE_DIR = fileURLToPath(new URL("fixtures/r1/", import.meta.url));
const REPO = fileURLToPath(new URL("../../", import.meta.url));
const RESULTS = fileURLToPath(new URL("../results/token-usage/", import.meta.url));
const DAY_MS = 86_400_000;

/** cache_read / (uncached_input + cache_read + cache_write), or null with no input. */
export function cacheHitRate(t) {
  const input = t.uncached_input + t.cache_read + t.cache_write;
  return input > 0 ? t.cache_read / input : null;
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const numbers = (xs) => xs.filter((x) => typeof x === "number" && Number.isFinite(x));
function m(name, unit, samples, labels) {
  const s = numbers(samples);
  return s.length === 0 ? null : { name, unit, samples: s, labels };
}

export function loadFixtureIndex(dir = FIXTURE_DIR) {
  return JSON.parse(readFileSync(join(dir, "fixtures.json"), "utf8"));
}

/** fixtureDigest: the r1 fixture tree, the observed launch sizes, and the corpus split the scenarios draw from. */
export function r1FixtureDigest(dir = FIXTURE_DIR, manifest = loadManifest()) {
  const parts = [
    `r1\0${digestFixtures(dir)}`,
    `observed-sizes\0sha256:${sha256(readFileSync(new URL("fixtures/observed-sizes.json", import.meta.url)))}`,
    `scoped-data-dev\0${manifest.splits.dev.digest}`,
  ];
  return `sha256:${sha256(parts.join("\n"))}`;
}

// --- KAI-009 launch scenarios: Kairos's injected scoped context per launch (estimates) ---------

export function scenarioMeasurements(xTokens) {
  const manifest = loadManifest();
  const world = loadWorld();
  const launch = runAllScenarios({ pools: factPools(loadSplit("dev", manifest)), sizes: loadObservedSizes(), budgets: world.budgets, xTokens });
  return launch.scenarios.flatMap(({ name, launches }) => {
    const labels = { fixture: `launch-${name}`, scenario: name, source: "fixture", component: "scoped_context", estimateMethod: ESTIMATE_METHOD };
    return [
      m("launch.injectedTokens", "tokens-estimate", launches.map((l) => estimateTokens(l.characters)), labels),
      m("launch.injectedCharacters", "characters", launches.map((l) => l.characters), labels),
      m("launch.excludedFacts", "count", launches.map((l) => l.excluded), labels),
    ];
  });
}

// --- Provider transcripts: provider-reported tokens -------------------------------------------

/** Per-session measurements; `perTurn` adds every main-transcript turn as samples. */
function sessionMeasurements(s, labels, perTurn) {
  const turns = s.turn_list ?? [];
  const reported = { ...labels, model: s.model ?? "unknown" };
  const out = [
    m("transcript.turns", "count", [s.turns], reported),
    m("transcript.subagentTurns", "count", [s.subagent_turns], reported),
    m("transcript.firstContextTokens", "tokens-reported", [s.first_context_tokens], reported),
    m("transcript.peakContextTokens", "tokens-reported", [s.peak_context_tokens], reported),
    m("transcript.contextWindowTokens", "tokens", [s.context_window], { ...reported, contextWindowSource: s.context_window_source ?? "unknown" }),
    m("transcript.total.uncachedInputTokens", "tokens-reported", [s.totals.uncached_input], reported),
    m("transcript.total.cacheReadTokens", "tokens-reported", [s.totals.cache_read], reported),
    m("transcript.total.cacheWriteTokens", "tokens-reported", [s.totals.cache_write], reported),
    m("transcript.total.outputTokens", "tokens-reported", [s.totals.output], reported),
    m("transcript.cacheHitRate", "ratio", [cacheHitRate(s.totals)], { ...reported, formula: "cache_read/(uncached_input+cache_read+cache_write)" }),
  ];
  if (perTurn) {
    out.push(
      m("transcript.turn.contextTokens", "tokens-reported", turns.map((t) => t.context_tokens), reported),
      m("transcript.turn.uncachedInputTokens", "tokens-reported", turns.map((t) => t.tokens.uncached_input), reported),
      m("transcript.turn.cacheReadTokens", "tokens-reported", turns.map((t) => t.tokens.cache_read), reported),
      m("transcript.turn.cacheWriteTokens", "tokens-reported", turns.map((t) => t.tokens.cache_write), reported),
      m("transcript.turn.outputTokens", "tokens-reported", turns.map((t) => t.tokens.output), reported),
      m("transcript.turn.cacheHitRate", "ratio", turns.map((t) => cacheHitRate(t.tokens)), reported),
    );
  }
  return out;
}

/** Kairos per-launch overhead: estimated Kairos-provided tokens against the reported first context. */
function launchMeasurements(launch, session, labels) {
  const provided = estimateTokens(launch.prompt_characters);
  const estimated = { ...labels, estimateMethod: ESTIMATE_METHOD };
  return [
    m("launch.kairosProvidedTokens", "tokens-estimate", [provided], estimated),
    m("launch.scopedContextTokens", "tokens-estimate", [estimateTokens(launch.scoped_context_characters)], estimated),
    session === null ? null : m("launch.firstContextTokens", "tokens-reported", [session.first_context_tokens], labels),
    session === null || session.first_context_tokens === 0
      ? null
      : m("launch.kairosShareOfFirstContext", "ratio", [provided / session.first_context_tokens], { ...labels, formula: "chars/4 estimate / provider-reported first context" }),
  ];
}

async function scanRoots(roots, keepTurns) {
  const claude = await scanClaudeTranscripts({ root: roots.claude, keepTurns, ...(roots.since === undefined ? {} : { since: roots.since }) });
  const codex = await scanCodexSessions({ root: roots.codex, keepTurns, ...(roots.since === undefined ? {} : { since: roots.since }) });
  return { claude, codex, sessions: [...claude.sessions, ...codex.sessions] };
}

const fixtureRoots = (dir) => ({ claude: join(dir, "claude", "projects"), codex: [join(dir, "codex", "sessions")] });

/** Fixture transcripts; throws when a listed fixture is missing (no silent partial result). */
export async function fixtureMeasurements(dir = FIXTURE_DIR) {
  const index = loadFixtureIndex(dir);
  const scan = await scanRoots(fixtureRoots(dir), true);
  const byId = new Map(scan.sessions.map((s) => [`${s.provider}:${s.provider_session_id}`, s]));
  if (byId.size !== index.transcripts.length) throw new Error(`fixtures.json lists ${index.transcripts.length} transcripts; the scan found ${byId.size}`);
  const out = [];
  for (const f of index.transcripts) {
    const s = byId.get(`${f.provider}:${f.provider_session_id.toLowerCase()}`);
    if (s === undefined) throw new Error(`fixture ${f.fixture}: no ${f.provider} transcript for its session`);
    const labels = { fixture: f.fixture, provider: f.provider, source: "fixture" };
    out.push(...sessionMeasurements(s, labels, true));
    if (f.launch) out.push(...launchMeasurements(f.launch, s, { ...labels, scenario: f.launch.scenario ?? "none" }));
  }
  const counts = { files: scan.claude.files_read + scan.codex.files_read, skipped: scan.claude.files_skipped + scan.codex.files_skipped };
  if (counts.skipped > 0) throw new Error(`${counts.skipped} fixture files were unreadable`);
  return { measurements: out, files: counts.files };
}

// --- Local store and transcripts (read-only) ---------------------------------------------------

/** Latest revision of every launch event since a time, with its run's provider session. */
export const LAUNCH_EVENTS_SQL = `
  WITH run_agents AS (
    SELECT runtime_id AS run_id, agent_id FROM sessions
    UNION
    SELECT json_extract(payload_json, '$.runtime_id'), json_extract(payload_json, '$.agent_id')
    FROM events WHERE type = 'runtime.started'
  )
  SELECT u.run_id AS run_id, u.component AS component, u.characters AS characters, u.ts AS ts,
    a.provider AS provider, lower(a.provider_session_id) AS provider_session_id
  FROM usage_events u
  LEFT JOIN (SELECT DISTINCT run_id, agent_id FROM run_agents) ra ON ra.run_id = u.run_id
  LEFT JOIN agents a ON a.id = ra.agent_id
  WHERE u.component IN ('agent_launch', 'scoped_context') AND u.run_id IS NOT NULL AND u.ts >= ?
    AND u.revision = (SELECT max(v.revision) FROM usage_events v WHERE v.id = u.id)
  ORDER BY u.ts, u.id`;

async function readStore(path, since, until) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return { launchRows: db.prepare(LAUNCH_EVENTS_SQL).all(since), eventSide: db.prepare(EVENT_SESSION_TOTALS_SQL).all(since, until) };
  } finally {
    db.close();
  }
}

/** One entry per run: Kairos-provided and scoped-context characters. */
export function launchesFromRows(rows) {
  const runs = new Map();
  for (const r of rows) {
    const run = runs.get(r.run_id) ?? { ts: r.ts, provider: r.provider ?? "unknown", provider_session_id: r.provider_session_id ?? null, prompt_characters: null, scoped_context_characters: null };
    if (r.component === "agent_launch") run.prompt_characters = r.characters;
    else run.scoped_context_characters = r.characters;
    runs.set(r.run_id, run);
  }
  return [...runs.values()];
}

export async function localMeasurements({ store, home, sinceDays, repeats }) {
  const until = Date.now();
  const since = until - sinceDays * DAY_MS;
  const roots = { claude: join(home, ".claude", "projects"), codex: [join(home, ".codex", "sessions"), join(home, ".codex", "archived_sessions")], since };
  const out = [];
  const scanMs = { claude: [], codex: [] };
  let scan = null;
  for (let r = 0; r < repeats; r += 1) {
    let t = performance.now();
    const claude = await scanClaudeTranscripts({ root: roots.claude, since });
    scanMs.claude.push(performance.now() - t);
    t = performance.now();
    const codex = await scanCodexSessions({ root: roots.codex, since });
    scanMs.codex.push(performance.now() - t);
    scan ??= { claude, codex, sessions: [...claude.sessions, ...codex.sessions] };
  }
  const local = { source: "local-store", sinceDays: String(sinceDays) };
  for (const provider of ["claude", "codex"]) {
    const s = scan[provider];
    const labels = { ...local, provider };
    out.push(
      m("local.transcriptScanMs", "ms", scanMs[provider].map((x) => Number(x.toFixed(3))), labels),
      m("local.transcriptBytes", "bytes", [s.bytes_read], labels),
      m("local.transcriptFiles", "count", [s.files_read], labels),
      m("local.transcriptFilesSkipped", "count", [s.files_skipped], labels),
      m("local.transcriptSessions", "count", [s.sessions.length], labels),
    );
    const sessions = s.sessions.filter((x) => x.turns > 0);
    out.push(
      m("transcript.firstContextTokens", "tokens-reported", sessions.map((x) => x.first_context_tokens), labels),
      m("transcript.peakContextTokens", "tokens-reported", sessions.map((x) => x.peak_context_tokens), labels),
      m("transcript.turns", "count", sessions.map((x) => x.turns), labels),
      m("transcript.total.uncachedInputTokens", "tokens-reported", sessions.map((x) => x.totals.uncached_input), labels),
      m("transcript.total.cacheReadTokens", "tokens-reported", sessions.map((x) => x.totals.cache_read), labels),
      m("transcript.total.cacheWriteTokens", "tokens-reported", sessions.map((x) => x.totals.cache_write), labels),
      m("transcript.total.outputTokens", "tokens-reported", sessions.map((x) => x.totals.output), labels),
      m("transcript.cacheHitRate", "ratio", sessions.map((x) => cacheHitRate(x.totals)), { ...labels, formula: "cache_read/(uncached_input+cache_read+cache_write)" }),
    );
  }
  if (store) {
    const { launchRows, eventSide } = await readStore(store, since, until);
    const launches = launchesFromRows(launchRows);
    const byId = new Map(scan.sessions.map((s) => [`${s.provider}:${s.provider_session_id}`, s]));
    // A provider session's first context belongs to its first launch; a resumed run has none of its own.
    const firstRun = new Set();
    const paired = [];
    for (const l of launches) {
      const key = `${l.provider}:${l.provider_session_id}`;
      if (l.provider_session_id === null || firstRun.has(key)) continue;
      firstRun.add(key);
      const s = byId.get(key);
      if (s !== undefined && s.first_context_tokens > 0 && l.prompt_characters !== null) paired.push({ l, s });
    }
    const labels = { ...local, estimateMethod: ESTIMATE_METHOD };
    out.push(
      m("local.launches", "count", [launches.length], local),
      m("local.pairedLaunches", "count", [paired.length], local),
      m("launch.kairosProvidedTokens", "tokens-estimate", launches.map((l) => (l.prompt_characters === null ? null : estimateTokens(l.prompt_characters))), labels),
      // B1: the average of these samples is the X-token average from real launches.
      m("launch.scopedContextTokens", "tokens-estimate", launches.map((l) => (l.scoped_context_characters === null ? null : estimateTokens(l.scoped_context_characters))), labels),
      m("launch.firstContextTokens", "tokens-reported", paired.map(({ s }) => s.first_context_tokens), local),
      m("launch.kairosShareOfFirstContext", "ratio", paired.map(({ l, s }) => estimateTokens(l.prompt_characters) / s.first_context_tokens), { ...local, formula: "chars/4 estimate / provider-reported first context" }),
    );
    const r = reconcileTranscriptUsage(scan.sessions, eventSide, { from: since, to: until });
    out.push(m("reconcile.sessions", "count", [r.matched], { ...local, kind: "matched" }));
    for (const kind of ["totals_differ", "estimates_only", "transcript_only", "event_only"]) {
      out.push(m("reconcile.sessions", "count", [r.issues.filter((i) => i.kind === kind).length], { ...local, kind }));
    }
  }
  return { measurements: out, scanMs: scanMs.claude.map((ms, i) => ms + scanMs.codex[i]) };
}

// --- Result ----------------------------------------------------------------------------------

function git(args) {
  return execFileSync("git", ["-C", REPO, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

function cv(samples) {
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  const sd = Math.sqrt(samples.reduce((a, b) => a + (b - mean) ** 2, 0) / (samples.length - 1));
  return mean > 0 ? sd / mean : 0;
}

/** Runs the harness and returns a schema-v1 result (not yet validated). */
export async function runR1({ lane = "local", repeats = 3, xTokens = X_TOKENS_TARGET, fixtures = FIXTURE_DIR, store = null, transcripts = null, sinceDays = 30, commit = null } = {}) {
  if (!Number.isInteger(repeats) || repeats < 1) throw new Error("--repeats must be a positive integer");
  const runs = [];
  for (let r = 0; r < repeats; r += 1) {
    const fixture = await fixtureMeasurements(fixtures);
    runs.push({ measurements: [...scenarioMeasurements(xTokens), ...fixture.measurements].filter(Boolean), files: fixture.files });
  }
  const first = JSON.stringify(runs[0].measurements);
  if (runs.some((r) => JSON.stringify(r.measurements) !== first)) throw new Error("token counts differ between repeats; deterministic inputs must give identical counts");
  const measurements = [...runs[0].measurements];
  let variance = { method: "none", sampleCount: repeats, value: null };
  let varianceBasis = `token counts are deterministic: ${repeats} repeats gave identical counts`;
  const labels = {};
  const useLocal = store !== null || transcripts !== null;
  if (useLocal) {
    const home = transcripts ?? homedir();
    const local = await localMeasurements({ store, home, sinceDays, repeats });
    measurements.push(...local.measurements.filter(Boolean));
    if (local.scanMs.length > 1) {
      variance = { method: "cv", sampleCount: local.scanMs.length, value: Number(cv(local.scanMs).toFixed(6)) };
      varianceBasis = "local transcript scan time (ms) across repeats; token counts are deterministic";
    }
    labels.localStore = store === null ? "none" : "kairos.db";
  }
  const previousLane = process.env.KAIROS_LANE;
  process.env.KAIROS_LANE = lane;
  let base;
  try {
    base = collectSystemInfo({ suite: SUITE, commit: commit ?? process.env.GITHUB_SHA ?? git(["rev-parse", "HEAD"]), fixtures });
  } finally {
    if (previousLane === undefined) delete process.env.KAIROS_LANE;
    else process.env.KAIROS_LANE = previousLane;
  }
  let dirty = "unknown";
  try {
    dirty = git(["status", "--porcelain", "--untracked-files=no"]) === "" ? "false" : "true";
  } catch {
    // Not a checkout: the commit came from GITHUB_SHA or the caller.
  }
  return {
    ...base,
    fixtureDigest: r1FixtureDigest(fixtures),
    variance,
    measurements,
    labels: {
      source: useLocal ? "local-store" : "fixture",
      fixtureKind: "synthetic-counts-only",
      xTokensTarget: String(X_TOKENS_TARGET),
      xTokensSource: "master plan 5.2 Scoped data row (provisional X)",
      xTokensUsed: String(xTokens),
      estimateMethod: ESTIMATE_METHOD,
      cacheHitRateFormula: "cache_read/(uncached_input+cache_read+cache_write)",
      repeats: String(repeats),
      varianceBasis,
      treeDirty: dirty,
      fixtureTranscriptFiles: String(runs[0].files),
      criteria: "R1,M11-C6",
      ...labels,
    },
  };
}

/** benchmarks/results/token-usage/<yyyy-mm-dd>-<lane>-<short-sha>[-hhmmss].json, never an existing file. */
export function committedResultPath(result, now = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const stem = `${day}-${result.platform.lane}-${result.commit.slice(0, 7)}`;
  const plain = join(RESULTS, `${stem}.json`);
  return existsSync(plain) ? join(RESULTS, `${stem}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.json`) : plain;
}

export function parseArgs(argv) {
  const args = { out: null, lane: "local", repeats: 3, x: X_TOKENS_TARGET, store: null, transcripts: null, sinceDays: 30, commitResult: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--commit-result") {
      args.commitResult = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    i += 1;
    if (flag === "--out") args.out = value;
    else if (flag === "--lane") args.lane = value;
    else if (flag === "--repeats") args.repeats = Number(value);
    else if (flag === "--x") args.x = Number(value);
    else if (flag === "--store") args.store = value;
    else if (flag === "--transcripts") args.transcripts = value;
    else if (flag === "--since-days") args.sinceDays = Number(value);
    else throw new Error(`unknown flag ${flag}`);
  }
  if (!Number.isInteger(args.x) || args.x < 1) throw new Error("--x must be a positive integer");
  if (!Number.isFinite(args.sinceDays) || args.sinceDays <= 0) throw new Error("--since-days must be positive");
  if (args.out !== null && args.commitResult) throw new Error("--out and --commit-result are exclusive");
  if (args.store !== null && !existsSync(args.store)) throw new Error(`--store ${args.store} does not exist`);
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = await runR1({ lane: args.lane, repeats: args.repeats, xTokens: args.x, store: args.store, transcripts: args.transcripts, sinceDays: args.sinceDays });
  const { valid, errors } = validateResult(result);
  if (!valid) throw new Error(`result failed schema validation:\n  ${errors.join("\n  ")}`);
  const json = JSON.stringify(result, null, 2) + "\n";
  if (Buffer.byteLength(json) > 1024 * 1024) throw new Error("result exceeds 1 MiB");
  const out = args.commitResult ? committedResultPath(result) : args.out;
  if (out === null) {
    process.stdout.write(json);
    return;
  }
  if (args.commitResult) mkdirSync(RESULTS, { recursive: true });
  writeFileSync(out, json, args.commitResult ? { flag: "wx" } : {});
  console.error(`wrote ${out}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error.stack ?? error.message);
    process.exit(1);
  });
}
