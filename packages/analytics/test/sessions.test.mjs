// KAI-127: usage.sessions' pure parts (request parsing, shaping, FQ's context-window rule), the
// per-file scan cache, usage.query's source and component dimensions, and the read-only agent
// query against the real storage workers. Fixtures: test/fixtures/transcripts (shared with
// transcript.test.mjs), copied to a temp root where a test changes mtimes or contents.
import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  TranscriptFileCache,
  aggregateUsage,
  contextWindow,
  normalizeUsageEvent,
  parseUsageQuery,
  parseUsageSessionsQuery,
  scanClaudeTranscripts,
  scanCodexSessions,
  shapeUsageSessions,
} from "@kairos/analytics";
import { openAnalyticsStore } from "./helpers.mjs";

const FIXTURES = fileURLToPath(new URL("./fixtures/transcripts/", import.meta.url));
const CLAUDE_ID = "0b0e2c58-6c1e-4f7e-9a51-2f5f6b1d7a01";
const CODEX_ID = "019ad0c4-1f2e-7a3b-8c4d-5e6f7a8b9c0d";
const ARCHIVED_ID = "019a3b2c-0d1e-7f20-8a31-b4c5d6e7f809";
const CANARY = "KAIROS-CANARY-7f3a9c";
const ZONE = "America/New_York";
const DAY = 86_400_000;

function tempFixtures(t) {
  const dir = mkdtempSync(join(tmpdir(), "kairos-sessions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(FIXTURES, dir, { recursive: true });
  return { dir, claude: join(dir, "claude", "projects"), codex: [join(dir, "codex", "sessions"), join(dir, "codex", "archived_sessions")] };
}

const agent = (id, provider, sessionId, extra = {}) => ({ agent_id: id, task_id: `task-${id}`, task_key: `KAI-${id}`, title: `Agent ${id}`, provider, provider_session_id: sessionId, ...extra });

// ---------------------------------------------------------------------------------------------
// Request parsing

test("parseUsageSessionsQuery takes ISO or Unix ms times and an optional IANA zone", () => {
  assert.deepEqual(parseUsageSessionsQuery({ from: "2026-11-01T04:00:00.000Z", to: 1_796_000_000_000, time_zone: ZONE }), {
    ok: true,
    query: { from: Date.parse("2026-11-01T04:00:00.000Z"), to: 1_796_000_000_000, time_zone: ZONE },
  });
  assert.deepEqual(parseUsageSessionsQuery({ from: 0, to: 0 }), { ok: true, query: { from: 0, to: 0, time_zone: null } });
  assert.deepEqual(parseUsageSessionsQuery({ from: 0, to: 0, time_zone: null }).query.time_zone, null);
  // Exactly 366 days is allowed.
  assert.equal(parseUsageSessionsQuery({ from: 0, to: 366 * DAY }).ok, true);
});

test("parseUsageSessionsQuery refuses unknown fields, bad times, a reversed or over-366-day range, and a bad zone", () => {
  const refused = (body, pattern) => {
    const r = parseUsageSessionsQuery(body);
    assert.equal(r.ok, false, JSON.stringify(body));
    assert.match(r.problem, pattern);
  };
  refused(null, /must be an object/);
  refused([], /must be an object/);
  refused({ from: 0, to: 1, group_by: [] }, /unknown field group_by/);
  refused({ to: 1 }, /ISO 8601/);
  refused({ from: "yesterday", to: 1 }, /ISO 8601/);
  refused({ from: -1, to: 1 }, /ISO 8601/);
  refused({ from: 1.5, to: 2 }, /ISO 8601/);
  refused({ from: true, to: 2 }, /ISO 8601/);
  refused({ from: 2, to: 1 }, /not be after/);
  refused({ from: 0, to: 366 * DAY + 1 }, /366 days/);
  refused({ from: 0, to: 1, time_zone: "Mars/Olympus" }, /IANA/);
  refused({ from: 0, to: 1, time_zone: "" }, /IANA/);
  refused({ from: 0, to: 1, time_zone: 5 }, /IANA/);
  refused({ from: 0, to: 1, time_zone: "A".repeat(65) }, /IANA/);
});

test("context window follows Focus Queue's rule: reported, else 1M past 200k peak, else 200k", () => {
  assert.equal(contextWindow({ context_window: 258_400, context_window_source: "reported", peak_context_tokens: 9_000 }), 258_400);
  assert.equal(contextWindow({ context_window: 200_000, context_window_source: "inferred", peak_context_tokens: 200_000 }), 200_000);
  assert.equal(contextWindow({ context_window: 1_000_000, context_window_source: "inferred", peak_context_tokens: 200_001 }), 1_000_000);
  // A Codex session that never reported a window gets the same rule.
  assert.equal(contextWindow({ context_window: null, context_window_source: null, peak_context_tokens: 0 }), 200_000);
  assert.equal(contextWindow({ context_window: null, context_window_source: null, peak_context_tokens: 300_000 }), 1_000_000);
});

// ---------------------------------------------------------------------------------------------
// Shaping

async function scanAll(roots, options = {}) {
  return [
    await scanClaudeTranscripts({ root: roots.claude, timeZone: ZONE, ...options }),
    await scanCodexSessions({ root: roots.codex, timeZone: ZONE, ...options }),
  ];
}

test("shapeUsageSessions: whole-session totals with subagents, days inside the range, FQ's window, sorted by total", async (t) => {
  const roots = tempFixtures(t);
  // The archived Codex rollout last changed long before the range: found, but unchanged since `from`.
  const old = new Date("2026-11-01T15:00:00.000Z");
  utimesSync(join(roots.codex[1], `rollout-2026-11-01T10-00-00-${ARCHIVED_ID}.jsonl`), old, old);
  const query = { from: Date.parse("2026-11-30T05:00:00.000Z"), to: Date.parse("2026-12-01T05:00:00.000Z"), time_zone: ZONE };
  const agents = [
    agent("a", "codex", CODEX_ID),
    agent("b", "claude", CLAUDE_ID, { task_id: null, task_key: null, title: null }),
    agent("c", "codex", ARCHIVED_ID),
    agent("d", "claude", "0f0f0f0f-1111-4222-8333-444455556666"),
  ];
  const ids = (p) => agents.filter((a) => a.provider === p).map((a) => a.provider_session_id);
  const scans = [
    await scanClaudeTranscripts({ root: roots.claude, timeZone: ZONE, since: query.from, sessionIds: ids("claude") }),
    await scanCodexSessions({ root: roots.codex, timeZone: ZONE, since: query.from, sessionIds: ids("codex") }),
  ];
  assert.deepEqual(scans[1].unchanged_ids, [ARCHIVED_ID]);
  const out = shapeUsageSessions(agents, scans, query);
  assert.deepEqual(out.sessions, [
    {
      agent_id: "b", task_id: null, task_key: null, title: null, provider: "claude", provider_session_id: CLAUDE_ID,
      turns: 3, first_context_tokens: 20010, peak_context_tokens: 20402, context_window: 200_000,
      totals: { uncached_input: 20, cache_read: 40300, cache_write: 21400, output: 240 },
      // 2026-11-29 (local) is before the range; the range ends 2026-12-01 00:00 local, so 12-01 is out.
      days: { "2026-11-30": { turns: 2, uncached_input: 8, cache_read: 20000, cache_write: 1300, output: 150 } },
    },
    {
      agent_id: "a", task_id: "task-a", task_key: "KAI-a", title: "Agent a", provider: "codex", provider_session_id: CODEX_ID,
      turns: 2, first_context_tokens: 12000, peak_context_tokens: 12500, context_window: 258_400,
      totals: { uncached_input: 13500, cache_read: 11000, cache_write: 0, output: 350 },
      days: { "2026-11-30": { turns: 1, uncached_input: 12000, cache_read: 0, cache_write: 0, output: 200 } },
    },
  ]);
  assert.equal(out.files_read, 3, "the Claude main and subagent transcripts and one Codex rollout");
  assert.equal(out.files_skipped, 0);
  assert.equal(out.bytes_read, scans[0].bytes_read + scans[1].bytes_read);
  assert.ok(out.bytes_read > 0);
  // Agent d has no transcript; agent c's transcript exists but is older than the range, so it is no data-quality issue.
  assert.ok(out.data_quality.includes("1 agents have no local transcript (e.g. d)"), JSON.stringify(out.data_quality));
  assert.ok(out.data_quality.some((n) => n.startsWith("1 sessions report no context window")));
  assert.ok(!JSON.stringify(out).includes("agent_id\":\"c\""));
});

test("shapeUsageSessions: a whole range keeps every day; an empty range keeps totals but no days; duplicates count once", async (t) => {
  const roots = tempFixtures(t);
  const scans = await scanAll(roots);
  const wide = shapeUsageSessions([agent("x", "claude", CLAUDE_ID.toUpperCase())], scans, { from: 0, to: Date.parse("2027-01-01T00:00:00.000Z"), time_zone: ZONE });
  assert.deepEqual(Object.keys(wide.sessions[0].days), ["2026-11-29", "2026-11-30", "2026-12-01"]);
  assert.equal(wide.sessions[0].provider_session_id, CLAUDE_ID, "lowercase");
  const empty = shapeUsageSessions([agent("x", "claude", CLAUDE_ID)], scans, { from: 5, to: 5, time_zone: ZONE });
  assert.deepEqual(empty.sessions[0].days, {});
  assert.equal(empty.sessions[0].totals.output, 240);
  const dup = shapeUsageSessions([agent("x", "claude", CLAUDE_ID), agent("y", "claude", CLAUDE_ID), agent("z", "kimi", CLAUDE_ID)], scans, { from: 0, to: 1, time_zone: ZONE });
  assert.deepEqual(dup.sessions.map((s) => s.agent_id), ["x"]);
  assert.ok(dup.data_quality.some((n) => n.startsWith("1 agents share a provider session")));
  // Ties sort by agent ID.
  const tie = shapeUsageSessions([agent("q", "codex", CODEX_ID), agent("p", "claude", CLAUDE_ID)], [scans[0], { ...scans[1], sessions: scans[1].sessions.map((s) => ({ ...s, totals: scans[0].sessions[0].totals })) }], { from: 0, to: 1, time_zone: ZONE });
  assert.deepEqual(tie.sessions.map((s) => s.agent_id), ["p", "q"]);
});

test("M10-C7/C15 privacy canary: transcript text never reaches a usage.sessions answer", async (t) => {
  const roots = tempFixtures(t);
  const scans = await scanAll(roots);
  const out = shapeUsageSessions([agent("a", "claude", CLAUDE_ID), agent("b", "codex", CODEX_ID), agent("c", "codex", ARCHIVED_ID)], scans, { from: 0, to: Date.parse("2027-01-01T00:00:00.000Z"), time_zone: ZONE });
  assert.equal(out.sessions.length, 3);
  const text = JSON.stringify(out);
  for (const secret of [CANARY, "refactor the parser", "subagent brief", "instructions", "/fixture/project", "Bash"]) assert.equal(text.includes(secret), false, secret);
});

// ---------------------------------------------------------------------------------------------
// Per-file cache

test("TranscriptFileCache: a second scan reads no bytes; a changed file, size or zone is read again", async (t) => {
  const roots = tempFixtures(t);
  const cache = new TranscriptFileCache();
  const first = await scanAll(roots, { cache });
  assert.equal(cache.size, 4, "claude main, claude subagent, two codex rollouts");
  assert.ok(first[0].bytes_read > 0 && first[1].bytes_read > 0);
  const second = await scanAll(roots, { cache });
  assert.equal(second[0].bytes_read + second[1].bytes_read, 0, "every file came from the cache");
  assert.equal(second[0].files_read + second[1].files_read, 4);
  assert.deepEqual(second.map((s) => s.sessions), first.map((s) => s.sessions));

  // A new turn appended to the subagent transcript changes its size: only that file is read again.
  const sub = join(roots.claude, "-fixture-project", CLAUDE_ID, "subagents", "agent-a1.jsonl");
  appendFileSync(sub, `${JSON.stringify({ type: "assistant", timestamp: "2026-12-01T16:00:00.000Z", message: { id: "msg_01T", model: "claude-haiku-4-5", usage: { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 9 } } })}\n`);
  const third = await scanAll(roots, { cache });
  assert.equal(third[1].bytes_read, 0);
  assert.ok(third[0].bytes_read > 0 && third[0].bytes_read < first[0].bytes_read, "only the subagent file was read");
  assert.equal(third[0].sessions[0].totals.output, 249);

  // Same size, new mtime: read again.
  const main = join(roots.claude, "-fixture-project", `${CLAUDE_ID}.jsonl`);
  const later = new Date(Date.now() + 60_000);
  utimesSync(main, later, later);
  const fourth = await scanAll(roots, { cache });
  assert.ok(fourth[0].bytes_read > 0);
  assert.equal(fourth[1].bytes_read, 0);

  // A different zone buckets days differently, so it never reuses another zone's entry.
  const utc = await scanCodexSessions({ root: roots.codex, timeZone: "UTC", cache });
  assert.ok(utc.bytes_read > 0);
  assert.deepEqual(Object.keys(utc.sessions.find((s) => s.provider_session_id === CODEX_ID).days), ["2026-12-01"]);

  // keepTurns never uses the cache.
  const turns = await scanClaudeTranscripts({ root: roots.claude, timeZone: ZONE, cache, keepTurns: true });
  assert.ok(turns.bytes_read > 0);
  assert.ok(Array.isArray(turns.sessions[0].turn_list));
});

test("TranscriptFileCache is bounded and drops the least recently used entry", () => {
  const cache = new TranscriptFileCache(2);
  const usage = { turns: 1 };
  cache.set("a", 1, 1, usage);
  cache.set("b", 1, 1, usage);
  assert.equal(cache.get("a", 1, 1), usage);
  cache.set("c", 1, 1, usage);
  assert.equal(cache.size, 2);
  assert.equal(cache.get("b", 1, 1), null, "b was least recently used");
  assert.equal(cache.get("a", 1, 1), usage);
  assert.equal(cache.get("a", 2, 1), null, "a size change misses");
  assert.equal(cache.get("a", 1, 2), null, "an mtime change misses");
  assert.equal(cache.hits, 2);
  assert.equal(cache.misses, 3);
});

test("a filtered Claude scan lists subagent folders only for the sessions it wants", async (t) => {
  const roots = tempFixtures(t);
  const none = await scanClaudeTranscripts({ root: roots.claude, sessionIds: ["0f0f0f0f-1111-4222-8333-444455556666"] });
  assert.deepEqual(none.sessions, []);
  assert.equal(none.files_read, 0);
  const one = await scanClaudeTranscripts({ root: roots.claude, sessionIds: [CLAUDE_ID.toUpperCase()] });
  assert.equal(one.sessions.length, 1);
  assert.equal(one.sessions[0].subagent_turns, 1);
});

// ---------------------------------------------------------------------------------------------
// usage.query: source and component

const latest = (id, source, component, extra = {}) => {
  const n = normalizeUsageEvent({ id, ts: Date.parse("2026-11-30T12:00:00.000Z"), source, component, characters: 40, provider: "claude", ...extra });
  assert.equal(n.ok, true, JSON.stringify(n.problems));
  return { ...n.row, project_id: null };
};

test("usage.query groups by source and component and filters by source", () => {
  const rows = [
    latest("e1", "kairosd", "agent_launch"),
    latest("e2", "transcript", "provider_turn", { actual_input_tokens: 5, actual_output_tokens: 7 }),
    latest("e3", "transcript", "provider_turn", { actual_input_tokens: 1, actual_output_tokens: 1 }),
  ];
  const parsed = parseUsageQuery({ group_by: ["source", "component"], from: 0, to: Date.parse("2027-01-01T00:00:00.000Z") });
  assert.equal(parsed.ok, true);
  const out = aggregateUsage(rows, parsed.query);
  assert.deepEqual(out.rows.map((r) => [r.key, r.runs, r.reported_output_tokens]), [
    [{ source: "kairosd", component: "agent_launch" }, 1, null],
    [{ source: "transcript", component: "provider_turn" }, 2, 8],
  ]);
  const filtered = parseUsageQuery({ group_by: ["component"], from: 0, to: Date.parse("2027-01-01T00:00:00.000Z"), filter: { source: "kairosd" } });
  assert.deepEqual(aggregateUsage(rows, filtered.query).rows.map((r) => r.key), [{ component: "agent_launch" }]);
  assert.equal(parseUsageQuery({ group_by: ["session"], from: 0, to: 1 }).ok, false);
  assert.equal(parseUsageQuery({ group_by: ["source", "source"], from: 0, to: 1 }).ok, false);
  assert.equal(parseUsageQuery({ group_by: [], from: 0, to: 1, filter: { source: "" } }).ok, false);
  assert.equal(parseUsageQuery({ group_by: [], from: 0, to: 1, filter: { source: "x".repeat(129) } }).ok, false);
});

// ---------------------------------------------------------------------------------------------
// Real storage: usage.session_agents (read-only) and usage.query with the new dimensions

let store;
before(async () => {
  store = await openAnalyticsStore();
});
after(async () => {
  await store?.close();
});

test("usage.session_agents reads every Claude and Codex agent with a session, its task key and title, lowercase", async () => {
  const claude = await store.seed({ tasks: 1, agents: 2, provider: "claude" });
  const codex = await store.seed({ tasks: 1, agents: 1, provider: "codex" });
  const kimi = await store.seed({ tasks: 1, agents: 1, provider: "kimi" });
  const [a, b] = claude.tasks[0].agents;
  const c = codex.tasks[0].agents[0];
  await store.sql("UPDATE agents SET provider_session_id = ?, title = 'Parser' WHERE id = ?", CLAUDE_ID.toUpperCase(), a.agent_id);
  await store.sql("UPDATE agents SET provider_session_id = '' WHERE id = ?", b.agent_id);
  await store.sql("UPDATE agents SET provider_session_id = ? WHERE id = ?", CODEX_ID, c.agent_id);
  await store.sql("UPDATE agents SET provider_session_id = ? WHERE id = ?", ARCHIVED_ID, kimi.tasks[0].agents[0].agent_id);
  const before = await store.all("SELECT count(*) AS n FROM agents");
  const rows = await store.query("usage.session_agents", {});
  const [keyA] = await store.all("SELECT key FROM tasks WHERE id = ?", claude.tasks[0].task_id);
  const [keyC] = await store.all("SELECT key FROM tasks WHERE id = ?", codex.tasks[0].task_id);
  assert.deepEqual(
    rows.map((r) => ({ ...r })).sort((x, y) => (x.provider < y.provider ? -1 : 1)),
    [
      { agent_id: a.agent_id, task_id: claude.tasks[0].task_id, task_key: keyA.key, title: "Parser", provider: "claude", provider_session_id: CLAUDE_ID },
      { agent_id: c.agent_id, task_id: codex.tasks[0].task_id, task_key: keyC.key, title: null, provider: "codex", provider_session_id: CODEX_ID },
    ],
  );
  assert.deepEqual(await store.all("SELECT count(*) AS n FROM agents"), before, "read-only");
});

test("usage.query on the reader groups by source and component and filters by source", async () => {
  const ts = Date.parse("2026-11-30T12:00:00.000Z");
  const rows = [
    { id: "q1", ts, source: "kairosd", component: "agent_launch", characters: 400 },
    { id: "q2", ts, source: "development", component: "steward", characters: 40, actual_input_tokens: 10, actual_output_tokens: 2 },
    { id: "q3", ts, source: "development", component: "steward", characters: 40 },
  ].map((input) => normalizeUsageEvent(input).row);
  await store.apply("usage.append_batch", { rows });
  const window = { from: ts, to: ts + 1 };
  const grouped = await store.query("usage.query", { group_by: ["source", "component"], ...window });
  assert.deepEqual(grouped.rows.map((r) => [r.key, r.estimated_input_tokens, r.reported_input_tokens]), [
    [{ source: "development", component: "steward" }, 20, 10],
    [{ source: "kairosd", component: "agent_launch" }, 100, null],
  ]);
  const filtered = await store.query("usage.query", { group_by: ["source"], filter: { source: "kairosd" }, ...window });
  assert.deepEqual(filtered.rows.map((r) => r.key), [{ source: "kairosd" }]);
  await assert.rejects(store.query("usage.query", { group_by: ["session"], ...window }), (e) => e.code === "E_INVALID_ARGUMENT" || /group_by/.test(e.message));
});
