// KAI-127: `usage.sessions` through kairosd's handler registry. The agents come from the real
// storage workers (the read-only `usage.session_agents` query); the transcripts are the analytics
// fixtures copied to a temp root: Claude with a subagent file, and Codex. Also: the wire adapter
// ignores unknown fields, refusals are E_INVALID_ARGUMENT, E_NOT_READY while storage initializes,
// one scan at a time with identical requests sharing it, the per-file cache, and the privacy canary.
// Counts only: no timing number here is evidence.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ANALYTICS_HANDLER_MODULE } from "@kairos/analytics";
import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { ksp } from "@kairos/ksp";
import { openStorage } from "@kairos/storage";
import { HandlerRegistry, KspFailure } from "../dist/ksp/handlers.js";
import { registerUsage } from "../dist/ksp/usage.js";
import { UsageService } from "../dist/usage.js";

const FIXTURES = fileURLToPath(new URL("../../../packages/analytics/test/fixtures/transcripts/", import.meta.url));
const SEED_MODULE = new URL("../../../packages/analytics/test/fixtures/test-module.mjs", import.meta.url).href;
const CLAUDE_ID = "0b0e2c58-6c1e-4f7e-9a51-2f5f6b1d7a01";
const CODEX_ID = "019ad0c4-1f2e-7a3b-8c4d-5e6f7a8b9c0d";
const ARCHIVED_ID = "019a3b2c-0d1e-7f20-8a31-b4c5d6e7f809";
const MISSING_ID = "0f0f0f0f-1111-4222-8333-444455556666";
const CANARY = "KAIROS-CANARY-7f3a9c";
const ZONE = "America/New_York";
const registry = ksp.kspRegistry();

let support;
let storage;
let roots;
let agents;
before(async () => {
  support = mkdtempSync(join(tmpdir(), "kairosd-usage-sessions-"));
  storage = await openStorage({
    supportDir: support,
    lock: { path: join(support, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "test",
    handlerModules: [DOMAIN_HANDLER_MODULE, ANALYTICS_HANDLER_MODULE, SEED_MODULE],
  });
  const seed = async (opts) => (await storage.apply("test.seed", opts)).result;
  const sql = (text, ...params) => storage.apply("test.sql", { sql: text, params });
  const claude = await seed({ tasks: 1, agents: 2, provider: "claude" });
  const codex = await seed({ tasks: 1, agents: 2, provider: "codex" });
  const [a, missing] = claude.tasks[0].agents;
  const [c, archived] = codex.tasks[0].agents;
  await sql("UPDATE agents SET provider_session_id = ?, title = 'Parser refactor' WHERE id = ?", CLAUDE_ID, a.agent_id);
  await sql("UPDATE agents SET provider_session_id = ? WHERE id = ?", MISSING_ID, missing.agent_id);
  await sql("UPDATE agents SET provider_session_id = ? WHERE id = ?", CODEX_ID.toUpperCase(), c.agent_id);
  await sql("UPDATE agents SET provider_session_id = ? WHERE id = ?", ARCHIVED_ID, archived.agent_id);
  const keys = await storage.query("test.all", { sql: "SELECT id, key FROM tasks", params: [] });
  const key = (id) => keys.find((k) => k.id === id).key;
  agents = {
    claude: { agent_id: a.agent_id, task_id: claude.tasks[0].task_id, task_key: key(claude.tasks[0].task_id) },
    missing: { agent_id: missing.agent_id },
    codex: { agent_id: c.agent_id, task_id: codex.tasks[0].task_id, task_key: key(codex.tasks[0].task_id) },
    archived: { agent_id: archived.agent_id },
  };
  const dir = mkdtempSync(join(tmpdir(), "kairosd-usage-sessions-transcripts-"));
  cpSync(FIXTURES, dir, { recursive: true });
  roots = { dir, claude: join(dir, "claude", "projects"), codex: [join(dir, "codex", "sessions"), join(dir, "codex", "archived_sessions")] };
  // The archived rollout has not changed since 2026-11-01: outside a range starting 2026-11-30.
  const old = new Date("2026-11-01T15:00:00.000Z");
  utimesSync(join(roots.codex[1], `rollout-2026-11-01T10-00-00-${ARCHIVED_ID}.jsonl`), old, old);
});
after(async () => {
  await storage?.close();
  rmSync(support, { recursive: true, force: true });
  rmSync(roots.dir, { recursive: true, force: true });
});

let n = 0;
const service = (store, sessions = { roots }) => new UsageService(store, { newId: () => `id-${(n += 1)}`, batchMs: 1, expiryJobMs: 0, sessions });
function endpoint(s) {
  const handlers = new HandlerRegistry();
  registerUsage(handlers, () => s, async () => s);
  const handler = handlers.get("usage.sessions").handler;
  return (body) => handler({ binding: null, role: "desktop", readonly: false }, body);
}
const code = async (promise) => {
  try {
    await promise;
    return null;
  } catch (error) {
    assert.ok(error instanceof KspFailure, String(error));
    return error.error.code;
  }
};
const RANGE = { from: "2026-11-30T05:00:00.000Z", to: "2026-12-02T05:00:00.000Z", time_zone: ZONE };

test("usage.sessions answers per-agent transcript usage: Claude with its subagent, Codex, task keys and titles, sorted by total", async () => {
  const s = service(storage);
  const call = endpoint(s);
  const out = await call(RANGE);
  assert.equal(registry.validateBody("usage.sessions", "response", out), null, "the answer matches its schema");
  assert.deepEqual(out.sessions, [
    {
      agent_id: agents.claude.agent_id, task_key: agents.claude.task_key, title: "Parser refactor", provider: "claude", provider_session_id: CLAUDE_ID,
      turns: 3, first_context_tokens: 20010, peak_context_tokens: 20402, context_window: 200_000,
      totals: { uncached_input: 20, cache_read: 40300, cache_write: 21400, output: 240 },
      days: {
        "2026-11-30": { turns: 2, uncached_input: 8, cache_read: 20000, cache_write: 1300, output: 150 },
        "2026-12-01": { turns: 1, uncached_input: 2, cache_read: 20300, cache_write: 100, output: 40 },
      },
    },
    {
      agent_id: agents.codex.agent_id, task_key: agents.codex.task_key, title: null, provider: "codex", provider_session_id: CODEX_ID,
      turns: 2, first_context_tokens: 12000, peak_context_tokens: 12500, context_window: 258_400,
      days: {
        "2026-11-30": { turns: 1, uncached_input: 12000, cache_read: 0, cache_write: 0, output: 200 },
        "2026-12-01": { turns: 1, uncached_input: 1500, cache_read: 11000, cache_write: 0, output: 150 },
      },
    },
  ]);
  assert.equal(out.files_read, 3);
  assert.equal(out.files_skipped, 0);
  assert.ok(out.bytes_read > 0);
  assert.ok(out.data_quality.includes(`1 agents have no local transcript (e.g. ${agents.missing.agent_id})`), JSON.stringify(out.data_quality));
  assert.equal(JSON.stringify(out).includes(agents.archived.agent_id), false, "an agent whose transcript predates the range is left out silently");

  // Reopening reads nothing again: every file comes from the per-file cache.
  const again = await call(RANGE);
  assert.equal(again.bytes_read, 0);
  assert.deepEqual(again.sessions, out.sessions);

  // A wider range brings the archived session back, with its reported window.
  const wide = await call({ from: "2026-10-01T00:00:00.000Z", to: "2026-12-31T00:00:00.000Z", time_zone: ZONE });
  assert.deepEqual(wide.sessions.map((r) => r.agent_id), [agents.claude.agent_id, agents.codex.agent_id, agents.archived.agent_id]);
  assert.equal(wide.sessions[2].context_window, 258_400);
  assert.deepEqual(Object.keys(wide.sessions[2].days), ["2026-11-01"]);
  await s.close();
});

test("M10-C7/C15 privacy canary: no seeded transcript text in any usage.sessions answer", async () => {
  const s = service(storage);
  const call = endpoint(s);
  for (const body of [RANGE, { from: "2026-01-01T00:00:00.000Z", to: Date.parse("2026-12-31T00:00:00.000Z") }]) {
    const text = JSON.stringify(await call(body));
    for (const secret of [CANARY, "refactor the parser", "subagent brief", "/fixture/project", "base_instructions"]) assert.equal(text.includes(secret), false, secret);
  }
  await s.close();
});

test("the wire adapter ignores unknown fields; bad values answer E_INVALID_ARGUMENT", async () => {
  const s = service(storage);
  const call = endpoint(s);
  const plain = await call(RANGE);
  assert.deepEqual((await call({ ...RANGE, zz_future: { a: 1 }, group_by: ["task"] })).sessions, plain.sessions, "M4 section 4.2: unknown fields are ignored");
  for (const body of [
    {},
    { from: "2026-11-30" },
    { from: "soon", to: "2026-12-01T00:00:00.000Z" },
    { from: -5, to: 10 },
    { from: 10, to: 5 },
    { from: 0, to: 366 * 86_400_000 + 1 },
    { from: 0, to: 1, time_zone: "Not/AZone" },
    { from: 0, to: 1, time_zone: 7 },
  ]) assert.equal(await code(call(body)), "E_INVALID_ARGUMENT", JSON.stringify(body));
  // The direct service call stays strict, like usage.query's normalizer.
  assert.equal(await code(s.sessions({ ...RANGE, zz: 1 })), "E_INVALID_ARGUMENT");
  await s.close();
});

test("E_NOT_READY while storage initializes, E_INTERNAL once analytics is known unavailable", async () => {
  const pending = new HandlerRegistry();
  registerUsage(pending, () => null, () => new Promise(() => {}));
  assert.equal(await code(pending.get("usage.sessions").handler({ binding: null }, RANGE)), "E_NOT_READY");
  const unavailable = new HandlerRegistry();
  registerUsage(unavailable, () => null, async () => null);
  await Promise.resolve();
  assert.equal(await code(unavailable.get("usage.sessions").handler({ binding: null }, RANGE)), "E_INTERNAL");
});

test("storage refusals map to KSP codes; a scan of no agents reads no transcripts", async () => {
  const failing = (code) => ({ apply: async () => ({ result: {} }), query: async () => Promise.reject(Object.assign(new Error("refused"), { code })) });
  assert.equal(await code(endpoint(service(failing("S_BUSY")))(RANGE)), "E_BUSY");
  assert.equal(await code(endpoint(service(failing("S_IO")))(RANGE)), "E_STORAGE");
  assert.equal(await code(endpoint(service(failing("WEIRD")))(RANGE)), "E_INTERNAL");
  // No agents: the default home roots are never touched, so the answer is empty and deterministic.
  const none = service({ apply: async () => ({ result: {} }), query: async () => [] }, {});
  assert.deepEqual(await endpoint(none)(RANGE), { sessions: [], files_read: 0, files_skipped: 0, bytes_read: 0, data_quality: [], next_cursor: null });
});

test("one scan at a time: identical requests share it, and a full waiting line answers E_BUSY", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let queries = 0;
  const gated = {
    apply: async () => ({ result: {} }),
    async query(name, params) {
      queries += 1;
      await gate;
      return storage.query(name, params);
    },
  };
  const s = service(gated, { roots, maxWaiting: 2 });
  const call = endpoint(s);
  const first = call(RANGE);
  const same = call({ ...RANGE });
  const others = [call({ ...RANGE, from: "2026-11-29T05:00:00.000Z" }), call({ ...RANGE, from: "2026-11-28T05:00:00.000Z" })];
  assert.equal(await code(call({ ...RANGE, from: "2026-11-27T05:00:00.000Z" })), "E_BUSY");
  await new Promise((r) => setImmediate(r));
  assert.equal(queries, 1, "the second scan waits for the first");
  release();
  const [a, b] = await Promise.all([first, same]);
  assert.deepEqual(a, b, "identical concurrent requests share one answer");
  await Promise.all(others);
  assert.equal(queries, 3, "three distinct scans ran, one after another");
  // The line drained, so a new request runs.
  assert.equal((await call(RANGE)).sessions.length, 2);
  await s.close();
});

test("the scan yields to the event loop between files instead of holding it", async () => {
  const s = service(storage, { roots });
  const call = endpoint(s);
  let ticks = 0;
  let done = false;
  const spin = () => {
    if (done) return;
    ticks += 1;
    setImmediate(spin);
  };
  setImmediate(spin);
  let out;
  try {
    out = await call({ from: "2026-01-01T00:00:00.000Z", to: Date.parse("2026-12-31T00:00:00.000Z"), time_zone: "UTC" });
  } finally {
    done = true;
  }
  assert.equal(out.files_read, 4);
  assert.ok(ticks >= out.files_read, `the loop turned ${ticks} times during a ${out.files_read}-file scan`);
  await s.close();
});

// Last, with the Antigravity test: each adds an agent to the shared storage. KAI-218: Gemini 0.73 chats under `.gemini/tmp`.
test("usage.sessions scans Gemini chats by header session ID, subagent chats included, within the schema", async (t) => {
  const GEMINI_ID = "3f1c2a4e-5b6d-4e7f-8a9b-0c1d2e3f4a5b";
  const gemini = (await storage.apply("test.seed", { tasks: 1, agents: 1, provider: "gemini" })).result.tasks[0].agents[0];
  await storage.apply("test.sql", { sql: "UPDATE agents SET provider_session_id = ? WHERE id = ?", params: [GEMINI_ID, gemini.agent_id] });
  const root = mkdtempSync(join(tmpdir(), "kairosd-usage-sessions-gemini-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const chats = join(root, "kairos-worktree", "chats");
  mkdirSync(join(chats, GEMINI_ID), { recursive: true });
  const reply = (id, tokens) => JSON.stringify({ id, timestamp: "2026-12-01T15:00:00.000Z", type: "gemini", content: CANARY, tokens, model: "gemini-2.5-pro" });
  writeFileSync(join(chats, "session-2026-12-01T15-00-3f1c2a4e.jsonl"), [
    JSON.stringify({ sessionId: GEMINI_ID, projectHash: "0".repeat(64), startTime: "2026-12-01T15:00:00.000Z", lastUpdated: "2026-12-01T15:00:00.000Z", kind: "main" }),
    JSON.stringify({ id: "u1", timestamp: "2026-12-01T15:00:00.000Z", type: "user", content: [{ text: CANARY }] }),
    reply("m1", { input: 1000, output: 40, cached: 600, thoughts: 10, tool: 0, total: 1050 }),
    reply("m1", { input: 1000, output: 40, cached: 600, thoughts: 10, tool: 0, total: 1050 }),
  ].join("\n") + "\n");
  writeFileSync(join(chats, GEMINI_ID, "helper.jsonl"), [
    JSON.stringify({ sessionId: "helper", kind: "subagent" }),
    reply("s1", { input: 200, output: 10, cached: 0, thoughts: 0, tool: 0, total: 210 }),
  ].join("\n") + "\n");
  const s = service(storage, { roots: { ...roots, gemini: root } });
  const out = await endpoint(s)(RANGE);
  assert.equal(registry.validateBody("usage.sessions", "response", out), null, "the answer matches its schema");
  const row = out.sessions.find((r) => r.agent_id === gemini.agent_id);
  assert.deepEqual({ provider: row.provider, provider_session_id: row.provider_session_id, turns: row.turns, totals: row.totals, days: row.days }, {
    provider: "gemini", provider_session_id: GEMINI_ID, turns: 1,
    totals: undefined,
    days: { "2026-12-01": { turns: 2, uncached_input: 600, cache_read: 600, cache_write: 0, output: 60 } },
  });
  assert.equal(JSON.stringify(out).includes(CANARY), false);
  await s.close();
});

// KAI-218: Antigravity CLI 1.5 conversations under `.gemini/antigravity-cli/brain`.
test("usage.sessions reads an Antigravity conversation by its ID, within the schema", async (t) => {
  const ID = "512d7d63-e859-4442-a954-30b77cfd8f75";
  const agent = (await storage.apply("test.seed", { tasks: 1, agents: 1, provider: "antigravity" })).result.tasks[0].agents[0];
  await storage.apply("test.sql", { sql: "UPDATE agents SET provider_session_id = ? WHERE id = ?", params: [ID, agent.agent_id] });
  const root = mkdtempSync(join(tmpdir(), "kairosd-usage-sessions-antigravity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const logs = join(root, ID, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const step = (step_index, extra) => JSON.stringify({ step_index, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-01T15:00:00Z", model: "gemini-4-neon", content: CANARY, ...extra });
  writeFileSync(join(logs, "transcript.jsonl"), [
    JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-12-01T15:00:00Z", content: CANARY }),
    step(1, { input_tokens: 400, cache_read_tokens: 600, output_tokens: 50 }), step(2, { input_tokens: 10, output_tokens: 5 }),
  ].join("\n") + "\n");
  const s = service(storage, { roots: { ...roots, antigravity: root } });
  const out = await endpoint(s)(RANGE);
  assert.equal(registry.validateBody("usage.sessions", "response", out), null, "the answer matches its schema");
  const row = out.sessions.find((r) => r.agent_id === agent.agent_id);
  assert.deepEqual([row.provider, row.turns, row.totals, row.days["2026-12-01"]], [
    "antigravity", 2, undefined, { turns: 2, uncached_input: 410, cache_read: 600, cache_write: 0, output: 55 },
  ]);
  assert.equal(JSON.stringify(out).includes(CANARY), false);
  await s.close();
});

// KAI-332 CI guard: with 600+ sessions (past the old ~478-session single-frame cliff), every
// usage.sessions page stays strictly within KSP's max_control_body, omits redundant fields,
// and returns every agent exactly once across pages.
test("KAI-332: usage.sessions paginates 600+ sessions within max_control_body and omits redundant fields", async () => {
  const { paginateUsageSessions } = await import("@kairos/analytics");
  const totalSessions = 650;
  const rows = Array.from({ length: totalSessions }, (_, i) => ({
    agent_id: `0193a1b2-c3d4-7e5f-8a6b-${String(i).padStart(12, "0")}`,
    task_key: `KAI-${String(i % 900 + 100)}`,
    title: `Session title for agent ${i} working on analytics`,
    provider: "claude",
    provider_session_id: `0b0e2c58-6c1e-4f7e-9a51-${String(i).padStart(12, "0")}`,
    turns: 12,
    first_context_tokens: 20_000 + i,
    peak_context_tokens: 80_000 + i,
    context_window: 200_000,
    days: {
      "2026-11-30": { turns: 6, uncached_input: 100, cache_read: 40_000, cache_write: 2_000, output: 500 },
      "2026-12-01": { turns: 6, uncached_input: 120, cache_read: 50_000, cache_write: 1_500, output: 600 },
    },
  }));
  const full = { sessions: rows, files_read: totalSessions, files_skipped: 0, bytes_read: totalSessions * 4096, data_quality: ["note"] };
  const seen = new Set();
  let cursor = null;
  let pages = 0;
  do {
    const page = paginateUsageSessions(full, cursor === null ? 0 : Number(cursor));
    const encoded = Buffer.byteLength(JSON.stringify(page), "utf8");
    assert.ok(encoded <= ksp.SENT_LIMITS.max_control_body, `page ${pages} is ${encoded} bytes, over max_control_body ${ksp.SENT_LIMITS.max_control_body}`);
    assert.equal(registry.validateBody("usage.sessions", "response", page), null, `page ${pages} matches schema`);
    for (const row of page.sessions) {
      assert.equal(Object.hasOwn(row, "task_id"), false, "redundant task_id omitted");
      assert.equal(Object.hasOwn(row, "totals"), false, "derivable totals omitted");
      assert.equal(seen.has(row.agent_id), false, `duplicate agent ${row.agent_id}`);
      seen.add(row.agent_id);
    }
    pages += 1;
    cursor = page.next_cursor;
  } while (cursor !== null && pages < 50);
  assert.equal(cursor, null, "final page clears next_cursor");
  assert.ok(pages >= 2, `expected multiple pages for ${totalSessions} sessions, got ${pages}`);
  assert.equal(seen.size, totalSessions, "every session returned exactly once");
});
