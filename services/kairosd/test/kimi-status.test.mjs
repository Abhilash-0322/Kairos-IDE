// KAI-105: Kimi Code status end to end over real M5 storage, the real Kimi adapter and 2.8 manifest,
// and the transcript driver, against a temporary Kimi home laid out as kimi 2.8.1 writes it:
//   - no session before the first prompt; the driver locates it through session_index.jsonl;
//   - an approval, its answer, and the turn end move the runtime machine; the located id binds;
//   - a subagent's approval, logged only in its own folder, also shows as waiting_approval, and the
//     recursive watch sees it without the 10 s fallback tick.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { kimiAdapter } from "@kairos/providers";
import { STORAGE_CODES } from "@kairos/storage";
import { openIdentityStore, seed, toRunning } from "./identity-helpers.mjs";

const { HookObservationSink } = await import(new URL("../dist/ksp/observations.js", import.meta.url).href);
const { TranscriptDriver } = await import(new URL("../dist/ksp/status-drivers.js", import.meta.url).href);

const ENTRY = kimiAdapter.entries.find((e) => e.version_range === ">=2.8.1 <2.9.0");
const SID = "session_c1cab830-ab93-4172-8eba-de4e71750bb0";

let store;
let task;
before(async () => {
  store = await openIdentityStore();
  ({ task } = await seed(store));
});
after(async () => store?.close());

const stateOf = async (s) => (await store.all("SELECT state FROM sessions WHERE id = ?", s.session_id))[0].state;
const conversationOf = async (s) => (await store.all("SELECT provider_session_id FROM agents WHERE id = ?", s.agent_id))[0].provider_session_id;
const until = async (check, ms = 3_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
};
const line = (r) => `${JSON.stringify(r)}\n`;

test("a Kimi agent: locate on first prompt, approval, answer, turn end, and a subagent's approval", async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "kimi-home-")));
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "kimi-wt-")));
  writeFileSync(join(home, "session_index.jsonl"), "");
  const s = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "kimi" });
  await toRunning(store, s);
  const key = { session_id: s.session_id, runtime_epoch: s.runtime_epoch };
  const startedAt = Date.now();
  let driver;
  const sink = new HookObservationSink({ storage: store.storage, codes: STORAGE_CODES, generations: { started: (k, e) => void driver.start(k, e), ended: (k) => driver.end(k) } });
  // A 60 s fallback tick: every change below must arrive through a watch event.
  driver = new TranscriptDriver({ sink, adapters: { kimi: kimiAdapter }, facts: async () => ({ provider: "kimi", cwd, provider_home: home, started_at: startedAt, entry: ENTRY }), fallbackMs: 60_000 });
  t.after(() => sink.end(key));
  sink.launch(key, ENTRY);
  await new Promise((r) => setTimeout(r, 100));

  // The first prompt: Kimi creates the session folder, its log, and the index row.
  const sessionDir = join(home, "sessions", "wd_kimi-wt_0123456789ab", SID);
  const main = join(sessionDir, "agents", "main", "wire.jsonl");
  mkdirSync(join(sessionDir, "agents", "main"), { recursive: true });
  const t0 = Date.now();
  writeFileSync(main, line({ type: "metadata", protocol_version: "1.5", created_at: t0 }) + line({ type: "turn.prompt", agentId: "main", turnId: 1, time: t0 + 1 }));
  appendFileSync(join(home, "session_index.jsonl"), line({ sessionId: SID, sessionDir, workDir: cwd }));
  assert.ok(await until(async () => (await conversationOf(s)) === SID), "the located session id binds");

  appendFileSync(main, line({ type: "interaction.request", agentId: "main", id: "ix-1", kind: "approval", time: Date.now() }));
  assert.ok(await until(async () => (await stateOf(s)) === "waiting_approval"), "main approval");
  appendFileSync(main, line({ type: "interaction.resolved", agentId: "main", id: "ix-1", time: Date.now() }));
  assert.ok(await until(async () => (await stateOf(s)) === "running"), "answered");

  const sub = join(sessionDir, "agents", "agent-0");
  mkdirSync(sub);
  writeFileSync(join(sub, "wire.jsonl"), line({ type: "context.append_loop_event", agentId: "agent-0", event: { type: "step.begin" }, time: Date.now() }));
  await new Promise((r) => setTimeout(r, 100));
  appendFileSync(join(sub, "wire.jsonl"), line({ type: "interaction.request", agentId: "agent-0", id: "ix-2", kind: "approval", time: Date.now() }));
  assert.ok(await until(async () => (await stateOf(s)) === "waiting_approval"), "a subagent's approval reaches the parent through the recursive watch");
  appendFileSync(join(sub, "wire.jsonl"), line({ type: "interaction.resolved", agentId: "agent-0", id: "ix-2", time: Date.now() }) + line({ type: "turn.ended", agentId: "agent-0", reason: "completed", time: Date.now() }));
  assert.ok(await until(async () => (await stateOf(s)) === "running"), "a subagent's turn end never ends the parent's turn");

  appendFileSync(main, line({ type: "turn.ended", agentId: "main", reason: "completed", turnId: 1, time: Date.now() }));
  assert.ok(await until(async () => (await stateOf(s)) === "waiting_input"), "turn end");
});
