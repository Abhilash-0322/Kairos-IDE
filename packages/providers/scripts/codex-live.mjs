#!/usr/bin/env node
// M8-C7 harness: N Codex sessions end to end through kairosd and the real PTY host.
// For each session it checks: created -> starting -> running observed; provider_session_id bound
// from inside the session (the rollout's session_meta, M8 section 7.4); at least one transcript
// observation recorded with source and age; session.terminate ends in cancelled; a natural exit
// (`/quit`) ends in sleeping, never completed. Odd sessions are terminated; even ones quit.
//
// Daytime, supervised only, in an isolated CODEX_HOME with a fresh login (KAI-036 launch brief).
// It refuses the user's own ~/.codex, never reads or copies auth.json, and runs only under
// `pnpm run heavy`. Dry run against the scripted fake: packages/providers/test/codex-harness.test.mjs.
//
//   KAIROS_PTY_BIN=<release kairos-pty> pnpm run heavy --label "M8-C7 codex-live" -- \
//     node packages/providers/scripts/codex-live.mjs --codex /opt/homebrew/Caskroom/codex/0.165.0/bin/codex \
//     --codex-home <isolated dir with a fresh login> --sessions 5 --out <evidence.json> [--prompt "<text>"]
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { applyProcessTrigger, recordObservation, startTracker, statusAge, statusAt, statusViewProblems } from "@kairos/domain";
import { DEFAULT_TMP_ROOTS, codexAdapter, createRolloutReader, isRefusal, locateRollout, resolveLaunch, stateMapFor, statusPolicyFor, storedArgv, within } from "@kairos/providers";

const pty = await import(new URL("../test/real-pty.mjs", import.meta.url).href);

const { values: opts } = parseArgs({
  options: {
    codex: { type: "string" },
    "codex-home": { type: "string" },
    sessions: { type: "string", default: "5" },
    out: { type: "string" },
    prompt: { type: "string" },
    "quit-input": { type: "string", default: "/quit\r" },
    "rollout-wait-ms": { type: "string", default: "30000" },
    "exit-wait-ms": { type: "string", default: "20000" },
  },
});

function fail(message) {
  console.error(`codex-live: ${message}`);
  process.exit(2);
}

if (!process.env.KAIROS_PTY_BIN) fail("KAIROS_PTY_BIN must name a release kairos-pty host");
if (!opts.codex || !isAbsolute(opts.codex)) fail("--codex must be the resolved absolute codex binary, never a shell function");
if (!opts["codex-home"]) fail("--codex-home is required: an isolated directory with a fresh login");
if (!existsSync(resolve(opts["codex-home"])) || !statSync(resolve(opts["codex-home"])).isDirectory()) fail("--codex-home must be an existing directory");
const codexHome = realpathSync(resolve(opts["codex-home"]));
const userHome = join(homedir(), ".codex");
if (existsSync(userHome) && realpathSync(userHome) === codexHome) fail("refusing the user's own ~/.codex; use an isolated CODEX_HOME");
const count = Number(opts.sessions);
if (!Number.isInteger(count) || count < 1 || count > 10) fail("--sessions must be 1 to 10");

const log = (line) => console.log(`codex-live: ${line}`);
const sha = (v) => createHash("sha256").update(v).digest("hex");
const scope = pty.scriptScope();
const base = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: homedir(), TERM: "xterm-256color", LANG: "en_US.UTF-8", CODEX_HOME: codexHome, CODEX_THREAD_ID: "parent-thread-must-not-leak", KAIROS_SESSION_ID: "parent-session-must-not-leak" };
const evidence = { criterion: "M8-C7", started_at: new Date().toISOString(), codex: opts.codex, codex_home: "<isolated, path withheld>", sessions: [], pass: false };

const probe = await codexAdapter.probe({
  os: "macos",
  binary: opts.codex,
  run: async (argv, { timeoutMs }) => {
    const r = spawnSync(argv[0], argv.slice(1), { encoding: "utf8", timeout: timeoutMs, env: { PATH: base.PATH, HOME: base.HOME, CODEX_HOME: codexHome } });
    return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut: r.error?.code === "ETIMEDOUT" };
  },
});
evidence.probe = { version: probe.version, matched: probe.matched, notice: probe.notice };
log(`probe: codex-cli ${probe.version ?? "?"}, manifest entry ${probe.matched ? probe.entry.version_range : "none (generic behavior)"}`);
const entry = probe.entry;
const policy = statusPolicyFor(entry);
const map = stateMapFor(entry);
const worktrees = mkdtempSync(join(tmpdir(), "kai036-c7-"));
// M11 (E8): an isolated CODEX_HOME often sits under /tmp (macOS caps socket paths at 104 bytes), which a
// workspace-write agent could write; so the harness excludes the temp roots from the sandbox then.
const tmpRoots = [...new Set([realpathSync(tmpdir()), ...DEFAULT_TMP_ROOTS])];
const excludeTmp = tmpRoots.some((r) => within(codexHome, r)) ? ["-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true"] : [];
evidence.excluded_temp_roots = excludeTmp.length > 0;

try {
  const { support, seed, proc, host, hostPid } = await pty.startDaemon(scope);
  const c = await pty.connect(support, proc.token);
  for (let i = 1; i <= count; i += 1) {
    const ending = i % 2 === 1 ? "terminate" : "natural_exit";
    const cwd = join(worktrees, `wt-${i}`);
    mkdirSync(cwd);
    const result = { session: i, ending, states: [], checks: {} };
    evidence.sessions.push(result);
    // No hook client is installed by this harness: hooks ride the launch only once kairosd accepts
    // agent.report observations (outline 1.7). The spec says so in runtime.hooks.
    const spec = codexAdapter.launchSpec({ session_id: "pending", runtime_epoch: 1, cwd: realpathSync(cwd), binary: opts.codex, codex_home: codexHome, tmp_roots: tmpRoots, runtime_version: probe.version, argv: excludeTmp }, entry);
    if (isRefusal(spec)) throw new Error(`launch refused: ${spec.code} ${spec.reason}`);
    result.stored_argv = storedArgv(spec).map((a) => (a === realpathSync(cwd) ? "<worktree>" : a));
    result.notices = spec.notices;
    result.runtime = spec.runtime; // M13: the version that runs this session, recorded for every session.
    const hookToken = randomBytes(32).toString("hex");
    const reportToken = randomBytes(32).toString("hex");
    const resolved = resolveLaunch(spec, entry, base, { hookToken, reportToken, secret: () => { throw new Error("no secret refs in a Codex launch"); } });

    const created = Date.now();
    const agent = seed.agents[i - 1];
    const key = await pty.createSession(c, `c7-${i}-${created}`, resolved, agent);
    host.pid ??= hostPid();
    let tracker = startTracker(key.session_id, key.runtime_epoch, created);
    result.states.push(tracker.snapshot.state);
    tracker = applyProcessTrigger(tracker, { kind: "spawn_sent" }, created, { channel: "pty:spawn" }).tracker;
    result.states.push(tracker.snapshot.state);
    await pty.waitFor(`session ${i} running`, async () => (await pty.listed(c, key))?.state === "running", 15_000);
    tracker = applyProcessTrigger(tracker, { kind: "host_running" }, Date.now(), { channel: "host:attached" }).tracker;
    result.states.push(tracker.snapshot.state);
    result.checks.created_starting_running = result.states.join(" -> ") === "created -> starting -> running";
    await pty.attach(c, key, `c7-${i}`);
    if (opts.prompt) await pty.typeInto(c, key, `${opts.prompt}\r`, `c7-${i}`);

    // Identity from inside the session: this runtime's rollout, then its session_meta.
    let located = null;
    await pty.waitFor(`session ${i} rollout`, async () => {
      const r = locateRollout({ codexHome, cwd: realpathSync(cwd), spawnedAt: created, now: Date.now(), entry });
      if (r.ok) located = r;
      return r.ok;
    }, Number(opts["rollout-wait-ms"]));
    const reader = createRolloutReader(located.path, key, entry);
    let bound = null;
    let transcriptObservations = 0;
    await pty.waitFor(`session ${i} transcript`, async () => {
      const polled = reader.poll(Date.now());
      bound ??= polled.identity;
      for (const obs of polled.observations) {
        tracker = recordObservation(tracker, obs, Date.now(), policy, map).tracker;
        transcriptObservations += 1;
      }
      return bound !== null && transcriptObservations > 0;
    }, Number(opts["rollout-wait-ms"]));
    result.provider_session_id = bound;
    result.checks.identity_bound_from_session = bound === located.thread_id && /^[0-9a-f]{8}-[0-9a-f]{4}-7/.test(bound);
    const now = Date.now();
    const view = statusAt(tracker, now, policy).view;
    const transcriptView = tracker.observations.some((o) => o.source === "transcript");
    result.status = { state: view.state, source: view.source, channel: view.channel, age_ms: statusAge(view, now), stale: view.stale };
    result.checks.transcript_observation_with_source_and_age = transcriptView && statusViewProblems(view).length === 0 && view.source === "transcript" && result.status.age_ms >= 0;

    // M8-C12's scan, where the binary reports its environment (the fake does; a real Codex does not).
    const runFile = existsSync(join(codexHome, "fake-codex-runs")) ? readdirSync(join(codexHome, "fake-codex-runs")).find((n) => n.startsWith(`${bound}-`)) : undefined;
    if (runFile) {
      const run = JSON.parse(readFileSync(join(codexHome, "fake-codex-runs", runFile), "utf8"));
      const values = Object.values(run.env_sha256);
      result.checks.hook_token_in_env = values.includes(sha(hookToken));
      result.checks.report_token_only_as_KAIROS_REPORT_TOKEN = run.env_sha256.KAIROS_REPORT_TOKEN === sha(reportToken) && values.filter((v) => v === sha(reportToken)).length === 1;
      result.checks.parent_identity_inherited = values.includes(sha(base.CODEX_THREAD_ID)) || values.includes(sha(base.KAIROS_SESSION_ID));
    } else {
      result.checks.env_scan = "not available for this binary";
    }
    result.checks.hook_token_in_stored_argv = result.stored_argv.join(" ").includes(hookToken);

    // The ending.
    if (ending === "terminate") {
      tracker = applyProcessTrigger(tracker, { kind: "terminate_requested" }, Date.now(), { channel: "ksp:session.terminate" }).tracker;
      const term = await pty.terminate(c, key, `c7-term-${i}-${created}`);
      if (!term.ok) throw new Error(`terminate refused: ${JSON.stringify(term.error)}`);
    } else {
      await pty.typeInto(c, key, opts["quit-input"], `c7-${i}`);
    }
    const exited = await pty.waitFor(`session ${i} exit`, async () => {
      const row = await pty.listed(c, key);
      return row?.exit ? row : null;
    }, Number(opts["exit-wait-ms"]));
    tracker = applyProcessTrigger(tracker, { kind: "exit", reason: exited.exit.reason }, Date.now(), { channel: "pty:exit", exit_code: exited.exit.exit_code }).tracker;
    const final = statusAt(tracker, Date.now(), policy).view;
    result.exit = { reason: exited.exit.reason, exit_code: exited.exit.exit_code };
    result.final_state = final.state;
    result.checks.ending = ending === "terminate" ? final.state === "cancelled" : final.state === "sleeping";
    result.checks.never_completed = final.state !== "completed";
    const ok = Object.entries(result.checks).every(([k, v]) => (k === "hook_token_in_env" || k === "parent_identity_inherited" || k === "hook_token_in_stored_argv" ? v === false : v === true || typeof v === "string"));
    result.pass = ok;
    log(`session ${i}: ${result.states.join(" -> ")}; thread ${bound}; ${result.status.source} ${result.status.state} age ${result.status.age_ms} ms; ${ending} -> ${final.state} (${exited.exit.reason}, code ${exited.exit.exit_code}); ${ok ? "PASS" : "FAIL"}`);
  }
  c.close();
  evidence.pass = evidence.sessions.length === count && evidence.sessions.every((s) => s.pass);
} catch (error) {
  evidence.error = String(error?.stack ?? error);
  log(`error: ${error?.message ?? error}`);
} finally {
  await scope.close();
  rmSync(worktrees, { recursive: true, force: true });
  evidence.finished_at = new Date().toISOString();
  if (opts.out) writeFileSync(opts.out, `${JSON.stringify(evidence, null, 2)}\n`);
}
log(`${evidence.sessions.filter((s) => s.pass).length}/${count} sessions passed`);
process.exit(evidence.pass ? 0 : 1);
