// Outline 4.1: EVENT_SESSION_TOTALS_SQL against the real storage workers, reconciled with the
// transcript scan of the same fixtures. The event side is built the way a capture path would:
// providerTurnEvent over the providers.ts readers, so matching totals prove the two paths agree.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ClaudeUsageReader,
  EVENT_SESSION_TOTALS_SQL,
  normalizeUsageEvent,
  providerTurnEvent,
  reconcileTranscriptUsage,
  scanClaudeTranscripts,
  scanCodexSessions,
} from "@kairos/analytics";
import { openAnalyticsStore } from "./helpers.mjs";

const FIXTURES = fileURLToPath(new URL("./fixtures/transcripts/", import.meta.url));
const CLAUDE_ID = "0b0e2c58-6c1e-4f7e-9a51-2f5f6b1d7a01";
const CODEX_ID = "019ad0c4-1f2e-7a3b-8c4d-5e6f7a8b9c0d";
const ARCHIVED_ID = "019a3b2c-0d1e-7f20-8a31-b4c5d6e7f809";
const ORPHAN_ID = "0f0f0f0f-1111-4222-8333-444455556666";
const FROM = Date.parse("2026-11-01T00:00:00.000Z");
const TO = Date.parse("2026-12-31T00:00:00.000Z");

let store;
let claude;
let codex;
before(async () => {
  store = await openAnalyticsStore();
  claude = await store.seed({ tasks: 1, agents: 3, provider: "claude" });
  codex = await store.seed({ tasks: 1, agents: 1, provider: "codex" });
});
after(async () => {
  await store?.close();
});

const append = async (inputs) => {
  const rows = inputs.map((input) => {
    const n = normalizeUsageEvent(input);
    assert.equal(n.ok, true, JSON.stringify(n.problems));
    return n.row;
  });
  await store.apply("usage.append_batch", { rows });
};

/** Provider-turn events for one transcript file; `runFor(i)` picks the run of turn i. */
function turnEvents(path, task, runFor) {
  const reader = new ClaudeUsageReader();
  const out = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const turn = reader.next(line);
    if (turn === null) continue;
    const run = runFor(out.length);
    out.push(providerTurnEvent(turn, { task_id: task, run_id: run, provider: "claude", source: "transcript", now: Date.parse("2026-11-30T00:00:00.000Z") }));
  }
  return out;
}

test("event-side totals join runs to provider sessions, through resumed-away generations, and reconcile", async () => {
  const task = claude.tasks[0].task_id;
  const [a, b, unbound] = claude.tasks[0].agents;
  const c = codex.tasks[0].agents[0];
  await store.sql("UPDATE agents SET provider_session_id = ? WHERE id = ?", CLAUDE_ID, a.agent_id);
  await store.sql("UPDATE agents SET provider_session_id = ? WHERE id = ?", ORPHAN_ID, b.agent_id);
  await store.sql("UPDATE agents SET provider_session_id = ? WHERE id = ?", CODEX_ID.toUpperCase(), c.agent_id);

  // Agent a's first generation was resumed away: its runtime survives only in runtime.started.
  const oldRuntime = randomUUID();
  await store.sql(
    "INSERT INTO events (aggregate_type, aggregate_id, type, schema_version, occurred_at, payload_json) VALUES ('session', ?, 'runtime.started', 1, ?, ?)",
    a.session_id,
    FROM,
    JSON.stringify({ session_id: a.session_id, agent_id: a.agent_id, task_id: task, runtime_id: oldRuntime, runtime_epoch: 1, pid: null }),
  );
  const main = join(FIXTURES, "claude", "projects", "-fixture-project", `${CLAUDE_ID}.jsonl`);
  const sub = join(FIXTURES, "claude", "projects", "-fixture-project", CLAUDE_ID, "subagents", "agent-a1.jsonl");
  const mainEvents = turnEvents(main, task, (i) => (i < 2 ? oldRuntime : a.runtime_id));
  assert.equal(mainEvents.length, 4, "msg A, msg B, the <synthetic> record, msg C");
  const ts = Date.parse("2026-11-30T12:00:00.000Z");
  const launch = (id, run, provider) => ({ id, ts, source: "kairosd", component: "agent_launch", provider, task_id: task, run_id: run, characters: 4000 });
  const corrected = randomUUID();
  await append([
    ...mainEvents,
    ...turnEvents(sub, task, () => a.runtime_id),
    launch(randomUUID(), a.runtime_id, "claude"),
    // A superseded revision never counts.
    { id: corrected, revision: 1, ts, source: "hook", component: "provider_turn", provider: "claude", task_id: task, run_id: a.runtime_id, characters: 0, actual_input_tokens: 999999, actual_output_tokens: 1 },
    { id: corrected, revision: 2, ts, source: "hook", component: "provider_turn", provider: "claude", task_id: task, run_id: a.runtime_id, characters: 0, actual_input_tokens: 0, actual_output_tokens: 0 },
    { id: randomUUID(), ts, source: "hook", component: "provider_turn", provider: "claude", task_id: task, run_id: b.runtime_id, characters: 0, actual_input_tokens: 7, cached_input_tokens: 0, actual_output_tokens: 3 },
    launch(randomUUID(), unbound.runtime_id, "claude"),
    launch(randomUUID(), c.runtime_id, "codex"),
    // A run no session or runtime.started names does not join.
    launch(randomUUID(), randomUUID(), "claude"),
  ]);

  const rows = await store.all(EVENT_SESSION_TOTALS_SQL, FROM, TO);
  assert.deepEqual(
    rows.map((r) => ({ ...r })),
    [
      { provider: "claude", provider_session_id: CLAUDE_ID, events: 7, reported_events: 6, input_tokens: 20, cached_input_tokens: 61700, output_tokens: 240, first_ts: Date.parse("2026-11-30T04:30:00.000Z"), last_ts: Date.parse("2026-12-01T15:00:00.000Z") },
      { provider: "claude", provider_session_id: ORPHAN_ID, events: 1, reported_events: 1, input_tokens: 7, cached_input_tokens: 0, output_tokens: 3, first_ts: ts, last_ts: ts },
      { provider: "codex", provider_session_id: CODEX_ID, events: 1, reported_events: 0, input_tokens: null, cached_input_tokens: null, output_tokens: null, first_ts: ts, last_ts: ts },
    ],
  );
  assert.deepEqual(await store.all(EVENT_SESSION_TOTALS_SQL, TO, TO + 1), [], "a session with no event in the window is not returned");

  const scans = [
    await scanClaudeTranscripts({ root: join(FIXTURES, "claude", "projects") }),
    await scanCodexSessions({ root: [join(FIXTURES, "codex", "sessions"), join(FIXTURES, "codex", "archived_sessions")] }),
  ];
  const r = reconcileTranscriptUsage(
    scans.flatMap((s) => s.sessions),
    rows,
    { from: FROM, to: TO },
  );
  assert.equal(r.compared, 1);
  assert.equal(r.matched, 1, "the Claude session's transcript and event totals agree, subagent included");
  assert.deepEqual(
    r.issues.map((i) => [i.kind, i.provider, i.provider_session_id]),
    [
      ["transcript_only", "codex", ARCHIVED_ID],
      ["estimates_only", "codex", CODEX_ID],
      ["event_only", "claude", ORPHAN_ID],
    ],
  );
});
