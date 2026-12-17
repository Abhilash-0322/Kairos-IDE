// Synthetic records shaped from Antigravity CLI 1.5.30 transcripts (KAI-218, stub-driven TUI, 2026-12-15).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AntigravityUsageReader, parseTranscriptLines, scanAntigravitySessions, shapeUsageSessions } from "@kairos/analytics";

const id = "512d7d63-e859-4442-a954-30b77cfd8f75";
const step = (step_index, tokens, extra = {}) => JSON.stringify({ step_index, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-15T22:18:04Z", model: "gemini-4-neon", content: "CANARY", ...tokens, ...extra });
const user = JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-15T22:18:03Z", content: "CANARY" });

test("a model step counts once, and its cached tokens are added to the input they were left out of", () => {
  const reader = new AntigravityUsageReader();
  assert.equal(reader.next(user), null);
  const turn = reader.next(step(1, { input_tokens: 400, cache_read_tokens: 600, output_tokens: 50 }));
  assert.deepEqual(turn.counts, { actual_input_tokens: 1000, actual_output_tokens: 50, actual_total_tokens: 1050, cached_input_tokens: 600 });
  assert.equal(turn.model, "gemini-4-neon");
  assert.equal(reader.next(step(1, { input_tokens: 400, cache_read_tokens: 600, output_tokens: 50 })), null);
  assert.ok(reader.next(step(1, { input_tokens: 1, output_tokens: 1 }, { created_at: "2026-12-15T22:20:00Z" })), "a rewind reuses the step number");
  for (const raw of ["broken", "{}", step(3, {}), step(4, { input_tokens: -1, output_tokens: "7" }), step(5, { input_tokens: 1, output_tokens: 1 }, { source: "SYSTEM" })]) assert.equal(reader.next(raw), null, raw);
});

test("a transcript folds into uncached input, cache reads and context, with no text", () => {
  const parsed = parseTranscriptLines("antigravity", [user, step(1, { input_tokens: 400, cache_read_tokens: 600, output_tokens: 50 }), step(2, { input_tokens: 100, output_tokens: 5 })], { timeZone: "UTC", keepTurns: true });
  assert.deepEqual([parsed.turns, parsed.totals, parsed.peak_context_tokens], [2, { uncached_input: 500, cache_read: 600, cache_write: 0, output: 55 }, 1000]);
  assert.equal(JSON.stringify(parsed).includes("CANARY"), false);
});

test("a scan finds conversations by folder name and skips folders without a transcript", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "kai218-agy-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const logs = join(root, id, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  mkdirSync(join(root, "90c1747d-de38-456f-8b17-8d639d96b325")); mkdirSync(join(root, "not-a-conversation"));
  writeFileSync(join(logs, "transcript.jsonl"), `${user}\n${step(1, { input_tokens: 400, cache_read_tokens: 600, output_tokens: 50 })}\n`);
  for (const sessionIds of [undefined, [id.toUpperCase()]]) {
    const scan = await scanAntigravitySessions({ root, timeZone: "UTC", ...(sessionIds === undefined ? {} : { sessionIds }) });
    assert.deepEqual([scan.sessions.map((s) => s.provider_session_id), scan.files_skipped], [[id], 0]);
    const shaped = shapeUsageSessions([{ agent_id: "a", task_id: "t", task_key: "KAI-218", title: null, provider: "antigravity", provider_session_id: id }], [scan], { from: Date.parse("2026-12-15"), to: Date.parse("2026-12-16"), time_zone: "UTC" });
    assert.equal(shaped.sessions[0].provider, "antigravity");
  }
  assert.equal((await scanAntigravitySessions({ root, sessionIds: ["3f1c2a4e-0000-4000-8000-000000000009"] })).sessions.length, 0);
});
