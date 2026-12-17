// KAI-105: Claude Code status over real M5 storage and the real Claude adapter and manifest.
//   - the hook map drives the runtime machine: approval, input, turn end, a subagent that never
//     moves the parent, and SessionStart binding the provider conversation once;
//   - the transcript driver tails a real file, follows a /clear to a new conversation, retries a
//     locate that fails until the file appears (Kimi), binds the located id, and corroborates Stop;
//   - the heuristic sampler annotates only process-ranked agents and writes only on change.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { claudeAdapter, claudeProjectSlug, claudeSessionIdFor, createClaudeTranscriptReader, unknownEntry } from "@kairos/providers";
import { STORAGE_CODES } from "@kairos/storage";
import { openIdentityStore, seed, toRunning } from "./identity-helpers.mjs";

const { HookObservationSink } = await import(new URL("../dist/ksp/observations.js", import.meta.url).href);
const { HeuristicSampler, TranscriptDriver } = await import(new URL("../dist/ksp/status-drivers.js", import.meta.url).href);

const ENTRY = claudeAdapter.entries[0];
const CONV = "6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f";
const CLEARED = "7a2b3c4d-5e6f-4a1b-9c2d-3e4f5a6b7c8d";

let store;
let task;
before(async () => {
  store = await openIdentityStore();
  ({ task } = await seed(store));
});
after(async () => store?.close());

async function running(provider = "claude") {
  const s = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider });
  await toRunning(store, s);
  const binding = { kind: "hook", task_id: s.task_id, agent_id: s.agent_id, session_id: s.session_id, runtime_epoch: s.runtime_epoch };
  return { s, binding, key: { session_id: s.session_id, runtime_epoch: s.runtime_epoch } };
}
const hook = (s, event, extra = {}, at = Date.now()) => ({ kind: "observation", session_id: s.session_id, runtime_epoch: s.runtime_epoch, observation: { hook_event_name: event, session_id: CONV, kairos_observed_at: at, ...extra } });
const stateOf = async (s) => (await store.all("SELECT state FROM sessions WHERE id = ?", s.session_id))[0].state;
const conversationOf = async (s) => (await store.all("SELECT provider_session_id FROM agents WHERE id = ?", s.agent_id))[0].provider_session_id;
const sources = async (s) => (await store.all("SELECT source FROM observations WHERE agent_id = ? ORDER BY observed_at, id", s.agent_id)).map((r) => r.source);
const until = async (check, ms = 3_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
};

test("M8 section 6.1 through the sink: prompt, tool, approval, question, turn end, and SessionStart identity", async () => {
  const sink = new HookObservationSink({ storage: store.storage, codes: STORAGE_CODES });
  const { s, binding, key } = await running();
  sink.launch(key, ENTRY);
  const t0 = Date.now();
  const steps = [
    ["SessionStart", { source: "startup" }, "running"],
    ["UserPromptSubmit", {}, "running"],
    ["PreToolUse", { tool_name: "Bash" }, "running"],
    ["PermissionRequest", { tool_name: "Bash" }, "waiting_approval"],
    ["Notification", { notification_type: "permission_prompt" }, "waiting_approval"],
    ["PostToolUse", { tool_name: "Bash" }, "running"],
    ["PreToolUse", { tool_name: "AskUserQuestion" }, "waiting_input"],
    ["PostToolUse", { tool_name: "AskUserQuestion" }, "running"],
    ["PreToolUse", { tool_name: "Read", agent_id: "sub-1" }, "running"],
    ["Stop", {}, "waiting_input"],
    ["Stop", { agent_id: "sub-1" }, "waiting_input"],
    ["PostToolUse", { tool_name: "Read", agent_id: "sub-1" }, "waiting_input"],
    ["UserPromptSubmit", {}, "running"],
    ["StopFailure", { error: "rate_limit" }, "blocked"],
  ];
  for (const [i, [event, extra, want]] of steps.entries()) {
    await sink.report(binding, hook(s, event, extra, t0 + i));
    assert.equal(await stateOf(s), want, `${i}: ${event} ${JSON.stringify(extra)}`);
  }
  assert.equal(await conversationOf(s), CONV, "the first SessionStart binds the conversation");
  await sink.report(binding, hook(s, "SessionStart", { source: "clear", session_id: CLEARED }, t0 + 100));
  assert.equal(await conversationOf(s), CONV, "set-once: a /clear does not rebind");
});

test("KAI-105 wait reason through the sink: AskUserQuestion is a question, Stop is idle, idle_prompt relabels neither; records say so", async () => {
  const sink = new HookObservationSink({ storage: store.storage, codes: STORAGE_CODES });
  const { s, binding, key } = await running();
  sink.launch(key, ENTRY);
  const t0 = Date.now();
  const steps = [
    ["UserPromptSubmit", {}, "running", null],
    ["PreToolUse", { tool_name: "AskUserQuestion" }, "waiting_input", "question"],
    ["Notification", { notification_type: "idle_prompt" }, "waiting_input", "question"],
    ["PostToolUse", { tool_name: "AskUserQuestion" }, "running", null],
    ["PreToolUse", { tool_name: "ExitPlanMode" }, "waiting_input", "question"],
    ["PostToolUse", { tool_name: "ExitPlanMode" }, "running", null],
    ["Stop", {}, "waiting_input", "turn_end"],
    ["Notification", { notification_type: "idle_prompt" }, "waiting_input", "turn_end"],
    ["UserPromptSubmit", {}, "running", null],
    ["PermissionRequest", { tool_name: "Bash" }, "waiting_approval", null],
  ];
  const summaries = [];
  for (const [i, [event, extra, state, reason]] of steps.entries()) {
    // 11 s apart, past M20's 10 s re-entry debounce, so each wait raises its own record.
    await sink.report(binding, hook(s, event, extra, t0 + i * 11_000));
    const snap = await sink.snapshot(s.agent_id);
    assert.deepEqual([snap.status.state, snap.status.wait_reason], [state, reason], `${i}: ${event} ${JSON.stringify(extra)}`);
    const open = snap.attention.find((r) => r.kind === "waiting_input");
    if (state === "waiting_input") summaries.push([open?.summary ?? null, open?.reason ?? null]);
  }
  assert.deepEqual(summaries, [
    ["Asked a question", "question"],
    ["Asked a question", "question"],
    ["Asked a question", "question"],
    ["Idle, ready for the next prompt", null],
    ["Idle, ready for the next prompt", null],
  ]);
});

test("KAI-105 decision D1 through the sink: Claude 2.1's AskUserQuestion permission prompt is a question; a real approval still needs approval", async () => {
  // The installed 2.1.x order (kairos.db, 2026-11-30 22:48): PreToolUse and PermissionRequest for
  // AskUserQuestion together, then the permission_prompt notification 6 s later.
  const sink = new HookObservationSink({ storage: store.storage, codes: STORAGE_CODES });
  const { s, binding, key } = await running();
  sink.launch(key, ENTRY);
  const t0 = Date.now();
  const steps = [
    ["UserPromptSubmit", {}, "running", null],
    ["PreToolUse", { tool_name: "AskUserQuestion" }, "waiting_input", "question"],
    ["PermissionRequest", { tool_name: "AskUserQuestion" }, "waiting_input", "question"],
    ["Notification", { notification_type: "permission_prompt" }, "waiting_input", "question"],
    ["Notification", { notification_type: "idle_prompt" }, "waiting_input", "question"],
    ["PostToolUse", { tool_name: "AskUserQuestion" }, "running", null],
    ["PreToolUse", { tool_name: "Bash" }, "running", null],
    ["PermissionRequest", { tool_name: "Bash" }, "waiting_approval", null],
    ["Notification", { notification_type: "permission_prompt" }, "waiting_approval", null],
    ["PostToolUse", { tool_name: "Bash" }, "running", null],
    ["Stop", {}, "waiting_input", "turn_end"],
  ];
  for (const [i, [event, extra, state, reason]] of steps.entries()) {
    await sink.report(binding, hook(s, event, extra, t0 + i * 11_000));
    const snap = await sink.snapshot(s.agent_id);
    assert.deepEqual([snap.status.state, snap.status.wait_reason], [state, reason], `${i}: ${event} ${JSON.stringify(extra)}`);
  }
});

test("unknown entry (a Claude version outside every range): hooks are recorded and move nothing", async () => {
  const sink = new HookObservationSink({ storage: store.storage, codes: STORAGE_CODES });
  const { s, binding, key } = await running();
  sink.launch(key, unknownEntry("claude", "2.3.0", "macos"));
  assert.equal((await sink.report(binding, hook(s, "Stop"))).effect, "ignored");
  assert.equal(await stateOf(s), "running");
});

function claudeHome(cwd) {
  const home = mkdtempSync(join(tmpdir(), "kairos-claude-home-"));
  return { home, dir: join(home, "projects", claudeProjectSlug(cwd)) };
}
const rec = (type, extra = {}, sid = CONV) => `${JSON.stringify({ type, sessionId: sid, timestamp: new Date().toISOString(), ...extra })}\n`;

test("the transcript driver tails the file event-driven, corroborates Stop, and follows /clear", async () => {
  const cwd = "/tmp/kairos-claude-driver-cwd";
  const { home, dir } = claudeHome(cwd);
  let driver;
  const sink = new HookObservationSink({ storage: store.storage, codes: STORAGE_CODES, hookSeen: (k, id) => driver.hookSeen(k, id), generations: { started: (k, e) => void driver.start(k, e), ended: (k) => driver.end(k) } });
  driver = new TranscriptDriver({ sink, adapters: { claude: claudeAdapter }, facts: async () => ({ provider: "claude", cwd, provider_home: home, started_at: Date.now() - 1_000, entry: ENTRY }), fallbackMs: 60_000 });
  const { s, binding, key } = await running();
  sink.launch(key, ENTRY);
  await new Promise((r) => setTimeout(r, 50));
  // Kairos's own --session-id names the first file; its folder does not exist yet (watch the parent).
  const first = join(dir, `${claudeSessionIdFor(key.session_id, key.runtime_epoch)}.jsonl`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(first, rec("user", { origin: { kind: "human" }, message: { content: "hi" } }, claudeSessionIdFor(key.session_id, key.runtime_epoch)));
  assert.ok(await until(async () => (await sources(s)).includes("transcript")), "the folder watch picked up the new file");
  assert.equal(await conversationOf(s), claudeSessionIdFor(key.session_id, key.runtime_epoch), "the file proved the conversation, so it is bound");

  // A /clear: SessionStart names a new conversation; the driver moves to its file.
  const cleared = join(dir, `${CLEARED}.jsonl`);
  writeFileSync(cleared, "");
  await sink.report(binding, { ...hook(s, "SessionStart", { source: "clear" }), observation: { hook_event_name: "SessionStart", session_id: CLEARED, source: "clear", kairos_observed_at: Date.now() } });
  await sink.report(binding, { ...hook(s, "Stop"), observation: { hook_event_name: "Stop", session_id: CLEARED, kairos_observed_at: Date.now() } });
  assert.equal(await stateOf(s), "waiting_input");
  let view = (await sink.snapshot(s.agent_id)).status;
  assert.equal(view.corroboration, "pending", "a Stop alone is uncorroborated (rule 8)");
  appendFileSync(cleared, rec("system", { subtype: "turn_duration", durationMs: 5 }, CLEARED));
  assert.ok(await until(async () => (await sink.snapshot(s.agent_id)).status.corroboration === "corroborated"), "the transcript's turn end corroborates the Stop");
  view = (await sink.snapshot(s.agent_id)).status;
  assert.deepEqual([view.state, view.source], ["waiting_input", "hook"]);
  sink.end(key);
  await driver.settled();
});

test("Kimi-shaped source: locate retries on every watch event until it succeeds, then the watch moves and the id binds", async () => {
  const root = mkdtempSync(join(tmpdir(), "kairos-locate-"));
  const wireDir = join(root, "sessions", "s1", "agents", "main");
  let locates = 0;
  const source = {
    watchDir: (ctx) => (ctx.provider_session_id === null ? root : wireDir),
    locate: () => {
      locates += 1;
      try {
        mkdirSync(wireDir, { recursive: false });
      } catch (error) {
        if (error.code !== "EEXIST") return { ok: false, reason: "no index yet" };
      }
      return { ok: true, path: join(wireDir, "wire.jsonl"), provider_session_id: CONV };
    },
    open: (path, ctx) => createClaudeTranscriptReader(path, ctx.binding, ENTRY, { sessionId: CONV, notBefore: 0 }),
  };
  const fake = { ...claudeAdapter, provider: "kimi", transcriptSource: () => source };
  let driver;
  const sink = new HookObservationSink({ storage: store.storage, codes: STORAGE_CODES, generations: { started: (k, e) => void driver.start(k, e), ended: (k) => driver.end(k) } });
  driver = new TranscriptDriver({ sink, adapters: { kimi: fake }, facts: async () => ({ provider: "kimi", cwd: "/x", provider_home: root, started_at: 0, entry: { ...ENTRY, provider: "kimi" } }), fallbackMs: 60_000 });
  const { s, key } = await running("kimi");
  sink.launch(key, { ...ENTRY, provider: "kimi" });
  await new Promise((r) => setTimeout(r, 50));
  mkdirSync(join(root, "sessions", "s1", "agents"), { recursive: true }); // the index appears (first prompt)
  assert.ok(await until(async () => locates >= 2), "a watch event retried locate");
  appendFileSync(join(wireDir, "wire.jsonl"), rec("system", { subtype: "turn_duration" }));
  assert.ok(await until(async () => (await conversationOf(s)) === CONV), "the located id binds once the file yields a record");
  sink.end(key);
});

test("the heuristic sampler annotates process-ranked agents only, and writes only on change", async () => {
  const sink = new HookObservationSink({ storage: store.storage, codes: STORAGE_CODES });
  const hookless = await running("generic");
  sink.launch(hookless.key, { ...ENTRY, provider: "generic", status_sources: ENTRY.status_sources.map((x) => (x.kind === "hook" || x.kind === "transcript" ? { ...x, available: { value: false, state: "verified-local", source: "test" } } : x)) });
  const hooked = await running();
  sink.launch(hooked.key, ENTRY);
  await sink.report(hooked.binding, hook(hooked.s, "UserPromptSubmit"));
  const rows = [
    { ...hookless.key, state: "running", head_seq: 10 },
    { ...hooked.key, state: "running", head_seq: 10 },
  ];
  const sampler = new HeuristicSampler({ sink, list: async () => rows, intervalMs: 30_000 });
  assert.equal(await sampler.tick(), 1, "only the process-ranked agent is annotated");
  assert.equal(await sampler.tick(), 0, "the same annotation is not written again");
  rows[0].head_seq = 25;
  assert.equal(await sampler.tick(), 1, "a head_seq change writes output_recent");
  const view = (await sink.snapshot(hookless.s.agent_id)).status;
  assert.deepEqual([view.state, view.source, view.activity], ["running", "process", "output_recent"]);
  assert.ok(!(await sources(hooked.s)).includes("heuristic"));
});

test("M8 section 8.3 expiry trigger: when the hook's running expires, the newer transcript interrupt drives the state", async () => {
  let clock = Date.now();
  // An entry whose hooks DO report interrupts (as Codex's do), so D1 does not apply and only expiry can.
  const NO_D1 = { ...ENTRY, hooks: { ...ENTRY.hooks, reports_interrupt: undefined } };
  const due = [];
  const sink = new HookObservationSink({ storage: store.storage, codes: STORAGE_CODES, now: () => clock, timer: (fire, ms) => { const item = { fire, at: clock + ms, live: true }; due.push(item); return () => { item.live = false; }; } });
  const { s, binding, key } = await running();
  sink.launch(key, NO_D1);
  await sink.report(binding, hook(s, "UserPromptSubmit", {}, clock));
  const parsed = (await import("@kairos/providers")).parseClaudeTranscriptLine(
    JSON.stringify({ type: "user", sessionId: CONV, timestamp: new Date(clock + 1_000).toISOString(), message: { content: [{ type: "text", text: "[Request interrupted by user]" }] } }),
    key, NO_D1, clock + 1_100, { sessionId: CONV });
  clock += 1_100;
  assert.equal((await sink.observe(key, parsed.observation)).effect, "ignored", "outranked by the unexpired hook running (ranking unchanged)");
  assert.equal(await stateOf(s), "running");
  clock += 120_000;
  const fired = due.filter((d) => d.live && d.at <= clock);
  assert.ok(fired.length >= 1, "the expiry trigger was set for the hook's expiry");
  for (const d of fired) d.fire();
  assert.ok(await until(async () => (await stateOf(s)) === "waiting_input"), "the expiry re-resolve applied the transcript's turn end");
  const view = (await sink.snapshot(s.agent_id)).status;
  assert.deepEqual([view.state, view.source, view.channel], ["waiting_input", "transcript", "claude:transcript:user:interrupted"]);
  sink.end(key);
});

test("review fix: an end() while start() awaits its launch facts leaves no tail, timer, or watch behind", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  let watches = 0;
  const sink = { observe: async () => null, sampleHeuristic: async () => "skipped", bindIdentity: async () => {}, transcriptResumePoint: async () => null };
  const driver = new TranscriptDriver({ sink, adapters: { claude: claudeAdapter }, facts: async () => { await gate; return { provider: "claude", cwd: "/x", provider_home: "/nonexistent-home", started_at: Date.now(), entry: ENTRY }; },
    watchFn: () => { watches += 1; return { on() {}, close() {} }; } });
  const key = { session_id: "0193a0c0-0000-7000-8000-0000000000ff", runtime_epoch: 1 };
  const started = driver.start(key, ENTRY);
  driver.end(key);
  release();
  await started;
  assert.equal(watches, 0, "the start gave up after end()");
  await driver.settled();
});

test("KAI-105 D1 through the sink: Esc while streaming and Esc on an approval show waiting_input at once", async () => {
  const sink = new HookObservationSink({ storage: store.storage, codes: STORAGE_CODES });
  const { parseClaudeTranscriptLine } = await import("@kairos/providers");
  const interrupt = (key, at) => parseClaudeTranscriptLine(JSON.stringify({ type: "user", sessionId: CONV, timestamp: new Date(at).toISOString(), message: { content: [{ type: "text", text: "[Request interrupted by user]" }] } }), key, ENTRY, at + 50, { sessionId: CONV }).observation;
  for (const held of ["UserPromptSubmit", "PermissionRequest"]) {
    const { s, binding, key } = await running();
    sink.launch(key, ENTRY);
    const t0 = Date.now() - 1_000; // both observations in the past, as real ones are on arrival
    await sink.report(binding, hook(s, held, { tool_name: "Bash" }, t0));
    assert.equal(await stateOf(s), held === "UserPromptSubmit" ? "running" : "waiting_approval");
    assert.equal((await sink.observe(key, interrupt(key, t0 + 200))).effect, "transition", held);
    assert.equal(await stateOf(s), "waiting_input");
    const view = (await sink.snapshot(s.agent_id)).status;
    assert.deepEqual([view.source, view.channel], ["transcript", "claude:transcript:user:interrupted"]);
    sink.end(key);
  }
});
