// Pure rules of M10: the estimate (section 3, M10-C1), provider accounting (section 4, M10-C11),
// event validation (section 5 rule 3), aggregation (section 8), and the provider translators.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ClaudeUsageReader,
  CodexUsageReader,
  aggregateUsage,
  characters,
  estimateTokens,
  launchPromptEvent,
  normalizeUsageEvent,
  parseUsageQuery,
  providerTurnEvent,
  reportedInput,
  reportedTotal,
  scopedContextEvent,
  scopedPlacementEvent,
} from "@kairos/analytics";

test("M10-C1: every section 3 estimate vector passes", () => {
  const vectors = [
    [0, 0],
    [1, 0],
    [2, 1],
    [5, 1],
    [6, 2],
    [3197, 799],
    [3198, 800],
    [3200, 800],
  ];
  for (const [chars, tokens] of vectors) assert.equal(estimateTokens(chars), tokens, `${chars} characters`);
  // Code points, not UTF-16 units: an emoji is one character.
  assert.equal(characters("a😀b"), 3);
  assert.equal("a😀b".length, 4);
  assert.throws(() => estimateTokens(-1), RangeError);
  assert.throws(() => estimateTokens(1.5), RangeError);
});

const counts = (provider, input, output, total, cached) => ({ provider, actual_input_tokens: input, actual_output_tokens: output, actual_total_tokens: total, cached_input_tokens: cached });

test("M10-C11: section 4 accounting vectors for Claude and Codex", () => {
  // [event, reportedInput, reportedTotal, why]
  const vectors = [
    [counts("claude", 100, 50, null, 1000), 1100, 1150, "Claude reports cache outside input: input + cached"],
    [counts("claude", 100, 50, null, null), 100, 150, "Claude with no cache"],
    [counts("claude", 100, 50, 150, 1000), 1100, 1150, "older Claude total without cached input is rebuilt from parts"],
    [counts("claude", null, null, 900, 1000), null, 900, "no parts: the stored total stands"],
    [counts("claude", null, 50, null, 1000), null, 50, "no input: cached alone is not input"],
    [counts("codex", 1100, 50, 1150, 1000), 1100, 1150, "Codex input already includes cached"],
    [counts("codex", 1100, null, null, 1000), 1100, 1100, "Codex input only"],
    [counts("codex", null, null, null, null), null, null, "nothing reported"],
    [counts("kimi", 500, 20, null, 300), 500, 520, "Kimi follows Codex"],
    [counts(null, 10, 5, null, 3), 10, 15, "unknown provider follows Codex"],
  ];
  for (const [event, input, total, why] of vectors) {
    assert.equal(reportedInput(event), input, `reportedInput: ${why}`);
    assert.equal(reportedTotal(event), total, `reportedTotal: ${why}`);
  }
});

const base = { id: "e1", ts: "2026-11-18T20:00:00.000Z", source: "kairosd", component: "agent_launch", characters: 400 };

test("usage.record bodies: the service computes the estimate and refuses anything that could carry text", () => {
  const ok = normalizeUsageEvent(base);
  assert.equal(ok.ok, true);
  assert.equal(ok.row.estimated_input_tokens, 100);
  assert.equal(ok.row.estimate_method, "chars/4");
  assert.equal(ok.row.revision, 1);
  assert.equal(ok.row.ts, Date.parse(base.ts));
  const refused = (extra, pattern) => {
    const r = normalizeUsageEvent({ ...base, ...extra });
    assert.equal(r.ok, false, JSON.stringify(extra));
    assert.match(r.problems.join("; "), pattern);
  };
  refused({ prompt: "secret" }, /unknown field prompt/);
  refused({ estimated_input_tokens: 5 }, /computed by the service/);
  refused({ estimate_method: "tiktoken" }, /estimate_method/);
  refused({ characters: -1 }, /characters/);
  refused({ revision: 0 }, /revision/);
  refused({ actual_input_tokens: 1.5 }, /actual_input_tokens/);
  refused({ component: "Has Spaces" }, /component/);
  refused({ model: "line\nbreak" }, /model/);
  refused({ component_detail: { note: "x".repeat(129) } }, /component_detail\.note/);
  refused({ component_detail: { text: "two\nlines" } }, /component_detail\.text/);
  refused({ component_detail: { nested: { a: 1 } } }, /component_detail\.nested/);
  refused({ component_detail: { "Bad Key": 1 } }, /key/);
  assert.equal(normalizeUsageEvent(null).ok, false);
});

test("launch-time helpers keep only lengths: the text never leaves", () => {
  const canary = "CANARY-7f3a-ZEBRA";
  const prompt = `system ${canary} 😀`;
  const launch = launchPromptEvent({ id: "l1", ts: 1, task_id: "t", run_id: "r", provider: "codex", model: "gpt-5", prompt });
  const scoped = scopedContextEvent({ id: "s1", ts: 1, task_id: "t", run_id: "r", provider: "codex", model: null, scopedBlock: canary, x_tokens: 800, cap_tokens: 799, selected_facts: 3, excluded_facts: 1 });
  const placed = scopedPlacementEvent({ id: "p1", ts: 1, task_id: null, scope: "task", target_id: "KAI-041", fact: canary, added: true, receipt_code: "R_PLACED" });
  for (const event of [launch, scoped, placed]) {
    assert.ok(!JSON.stringify(event).includes(canary));
    const r = normalizeUsageEvent(event);
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.ok(!JSON.stringify(r.row).includes(canary));
  }
  assert.equal(launch.characters, characters(prompt));
  assert.equal(scoped.component, "scoped_context");
  assert.deepEqual(scoped.component_detail, { x_tokens: 800, cap_tokens: 799, selected_facts: 3, excluded_facts: 1 });
  assert.equal(placed.provider, null);
  assert.equal(placed.component_detail.estimated_input_tokens, estimateTokens(canary.length));
});

const tokenCount = (ts, total, last) => JSON.stringify({ timestamp: ts, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: total, last_token_usage: last, model_context_window: 272000 } } });

test("Codex token_count: one turn per change in the running total; input already includes cached", () => {
  const reader = new CodexUsageReader();
  const lines = [
    JSON.stringify({ timestamp: "2026-11-18T20:00:00.000Z", type: "turn_context", payload: { model: "gpt-5.1-codex", cwd: "/w" } }),
    JSON.stringify({ timestamp: "2026-11-18T20:00:01.000Z", type: "response_item", payload: { type: "message", content: [{ text: "PROMPT TEXT" }] } }),
    tokenCount("2026-11-18T20:00:02.000Z", { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50, total_tokens: 1050 }, { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50, total_tokens: 1050 }),
    tokenCount("2026-11-18T20:00:03.000Z", { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50, total_tokens: 1050 }, { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50, total_tokens: 1050 }),
    JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: null } }),
    "not json",
    tokenCount("2026-11-18T20:00:09.000Z", { input_tokens: 2500, cached_input_tokens: 1500, output_tokens: 80, total_tokens: 2580 }, { input_tokens: 1500, cached_input_tokens: 900, output_tokens: 30, total_tokens: 1530 }),
  ];
  const turns = lines.map((l) => reader.next(l)).filter((t) => t !== null);
  assert.equal(turns.length, 2, "the repeated total is not a new turn");
  assert.deepEqual(turns[1], {
    key: "t2",
    ts: Date.parse("2026-11-18T20:00:09.000Z"),
    model: "gpt-5.1-codex",
    counts: { actual_input_tokens: 1500, actual_output_tokens: 30, actual_total_tokens: 1530, cached_input_tokens: 900 },
  });
  const event = providerTurnEvent(turns[1], { task_id: "task", run_id: "run", provider: "codex", source: "transcript", now: 0 });
  assert.equal(event.id, "run.codex.t2");
  assert.equal(event.characters, 0);
  const row = normalizeUsageEvent(event);
  assert.equal(row.ok, true);
  assert.equal(reportedInput(row.row), 1500);
  assert.equal(reportedTotal(row.row), 1530);
  assert.ok(!JSON.stringify(turns).includes("PROMPT TEXT"));
});

test("Claude usage: cached = cache reads + cache writes, outside input; one count per message", () => {
  const reader = new ClaudeUsageReader();
  const usage = { input_tokens: 12, cache_creation_input_tokens: 300, cache_read_input_tokens: 9000, output_tokens: 40 };
  const line = (block) => JSON.stringify({ timestamp: "2026-11-18T20:00:00.000Z", type: "assistant", message: { id: "msg_01ABC", model: "claude-opus-4-1", content: [{ type: "text", text: `BLOCK ${block}` }], usage } });
  const turns = [line(1), line(2), JSON.stringify({ type: "user", message: { content: "hi" } })].map((l) => reader.next(l)).filter((t) => t !== null);
  assert.equal(turns.length, 1, "a message repeats its usage on every block and counts once");
  assert.deepEqual(turns[0].counts, { actual_input_tokens: 12, actual_output_tokens: 40, actual_total_tokens: null, cached_input_tokens: 9300 });
  const row = normalizeUsageEvent(providerTurnEvent(turns[0], { task_id: "t", run_id: "r", provider: "claude", source: "hook", now: 5 })).row;
  assert.equal(reportedInput(row), 9312);
  assert.equal(reportedTotal(row), 9352);
  const synthetic = new ClaudeUsageReader().next(JSON.stringify({ message: { id: "msg_2", model: "<synthetic>", usage } }));
  assert.equal(providerTurnEvent(synthetic, { task_id: "t", run_id: "r", provider: "claude", source: "hook", now: 5 }).model, null, "an odd model name drops the name, not the counts");
});

test("usage.query parsing refuses malformed requests", () => {
  assert.equal(parseUsageQuery({ group_by: ["task"], from: 0, to: 10 }).ok, true);
  for (const bad of [null, { group_by: ["week"], from: 0, to: 1 }, { group_by: ["task", "task"], from: 0, to: 1 }, { group_by: [], from: 5, to: 1 }, { group_by: [], from: "x", to: 1 }, { group_by: [], from: 0, to: 1, filter: { prompt: "x" } }, { group_by: [], from: 0, to: 1, extra: 1 }]) {
    assert.equal(parseUsageQuery(bad).ok, false, JSON.stringify(bad));
  }
});

test("aggregates keep estimates and reported counts apart, and label every row", () => {
  const row = (over) => ({ ...normalizeUsageEvent({ ...base, ...over }).row, project_id: "p" });
  const latest = [
    row({ id: "a1", run_id: "ra", task_id: "t1", provider: "claude", characters: 400 }),
    row({ id: "a2", run_id: "ra", task_id: "t1", provider: "claude", characters: 0, component: "provider_turn", actual_input_tokens: 10, cached_input_tokens: 90, actual_output_tokens: 5 }),
    row({ id: "b1", run_id: "rb", task_id: "t1", provider: "claude", characters: 800 }),
    row({ id: "c1", run_id: "rc", task_id: "t2", provider: "codex", characters: 40, ts: Date.parse("2026-11-19T01:00:00.000Z") }),
  ];
  const q = (group_by) => parseUsageQuery({ group_by, from: 0, to: Date.parse("2027-01-01") }).query;
  const byTask = aggregateUsage(latest, q(["task"]));
  assert.equal(byTask.rows.length, 2);
  const t1 = byTask.rows.find((r) => r.key.task === "t1");
  assert.deepEqual(t1, {
    key: { task: "t1" },
    estimated_input_tokens: 300,
    estimate_method: "chars/4",
    reported_input_tokens: 100,
    reported_output_tokens: 5,
    reported_total_tokens: 105,
    cached_input_tokens: 90,
    runs: 2,
    estimated_only_runs: 1,
  });
  const t2 = byTask.rows.find((r) => r.key.task === "t2");
  assert.equal(t2.reported_input_tokens, null, "no provider count is never shown as 0");
  assert.equal(t2.estimated_only_runs, 1);
  const byDay = aggregateUsage(latest, q(["provider", "day"]));
  assert.deepEqual(byDay.rows.map((r) => r.key), [{ provider: "claude", day: "2026-11-18" }, { provider: "codex", day: "2026-11-19" }]);
  assert.ok(byDay.rows.every((r) => r.estimate_method === "chars/4"));
  assert.match(byDay.data_quality.join("\n"), /claude reported_input_tokens include cached tokens/);
  const filtered = aggregateUsage(latest, parseUsageQuery({ group_by: ["model"], from: 0, to: Date.parse("2027-01-01"), filter: { provider: "codex" } }).query);
  assert.deepEqual(filtered.rows.map((r) => [r.key.model, r.runs]), [["none", 1]]);
});
