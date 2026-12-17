// KAI-127 lane 3: loading Token analytics from kairosd, against a fake bridge. The KAI-127 kairosd
// groups usage.query by source and component and serves usage.sessions; an older kairosd refuses
// the new group_by values (E_INVALID_ARGUMENT) and does not know usage.sessions (E_UNKNOWN_TYPE).
// Both paths must render, with plain notes instead of errors. Build first: pnpm exec tsc -b apps/desktop.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { errorCode, isRefused, isUnavailable, parseUsageQuery, parseUsageSessions } from "../dist/renderer/api/analytics.js";
import { FULL_GROUP_BY, LEGACY_GROUP_BY, SESSIONS_MAX_RANGE_MS, loadAnalyticsInput, sessionToAgent, sessionsWindow } from "../dist/renderer/settings/analytics/load.js";
import { buildAnalytics } from "../dist/renderer/settings/analytics/model.js";
import { AnalyticsView, SESSIONS_NOTE, STEPS_NOTE, USAGE_NOTE, emptyInput } from "../dist/renderer/settings/analytics/AnalyticsPage.js";
import { FakeBridge } from "./fake-bridge.mjs";

const TZ = "America/New_York";
const NOW = Date.parse("2026-12-03T15:00:00Z");
const DEC3 = Date.parse("2026-12-03T05:00:00Z");
const refused = () => Object.assign(new Error("group_by must be distinct values of task, project, provider, model, day"), { code: "E_INVALID_ARGUMENT" });

const aggregate = (key, extra = {}) => ({
  key, estimated_input_tokens: 0, estimate_method: "chars/4", reported_input_tokens: null, reported_output_tokens: null,
  reported_total_tokens: null, cached_input_tokens: null, runs: 0, estimated_only_runs: 0, ...extra,
});

const SESSION = {
  agent_id: "a1", task_id: "t1", task_key: "KAI-127", title: "Lane 3", provider: "claude", provider_session_id: "ABCDEF-123456",
  turns: 12, first_context_tokens: 28_000, peak_context_tokens: 240_000, context_window: 0,
  totals: { uncached_input: 100, cache_read: 50_000, cache_write: 4000, output: 900 },
  days: { "2026-12-03": { turns: 12, uncached_input: 100, cache_read: 50_000, cache_write: 4000, output: 900 }, "bad-key": { turns: 1 } },
};

/** The KAI-127 kairosd: today's window answers launch and steward rows; other days are empty. */
function currentKairosd() {
  const bridge = new FakeBridge();
  bridge.on("usage.query", (body) => {
    assert.deepEqual(body.group_by, FULL_GROUP_BY);
    if (body.from !== DEC3) return { rows: [], data_quality: [] };
    return {
      rows: [
        aggregate({ source: "kairosd", component: "agent_launch", provider: "claude" }, { estimated_input_tokens: 700, runs: 1, estimated_only_runs: 1 }),
        aggregate({ source: "kairosd", component: "scoped_context", provider: "claude" }, { estimated_input_tokens: 700, runs: 1, estimated_only_runs: 1 }),
        aggregate({ source: "development", component: "provider_usage", provider: "claude" }, { reported_input_tokens: 3000, reported_output_tokens: 200, reported_total_tokens: 3200, cached_input_tokens: 2000, runs: 1 }),
        aggregate({ source: "development", component: "steward_prompt", provider: "claude" }, { estimated_input_tokens: 400, runs: 1, estimated_only_runs: 1 }),
      ],
      data_quality: [],
    };
  });
  bridge.on("usage.sessions", () => ({ sessions: [SESSION], files_read: 2, files_skipped: 0, bytes_read: 4096, data_quality: ["agent a9 has no transcript"] }));
  return bridge;
}

/** The installed kairosd: no source or component, and no usage.sessions. */
function olderKairosd() {
  const bridge = new FakeBridge();
  bridge.on("usage.query", (body) => {
    if (body.group_by.includes("source") || body.group_by.includes("component")) return refused();
    assert.deepEqual(body.group_by, LEGACY_GROUP_BY);
    return body.from === DEC3 ? { rows: [aggregate({ provider: "claude" }, { estimated_input_tokens: 1100, reported_total_tokens: 3200, runs: 3 })], data_quality: [] } : { rows: [], data_quality: [] };
  });
  return bridge;
}

const render = (model, range = 7) => renderToStaticMarkup(createElement(AnalyticsView, { model, loading: false, range, onRange() {}, onClose() {} }));

test("error codes: unknown methods and relay refusals are unavailable; E_INVALID_ARGUMENT is refused", () => {
  assert.equal(errorCode(Object.assign(new Error("x"), { code: "E_UNKNOWN_TYPE" })), "E_UNKNOWN_TYPE");
  assert.equal(errorCode(new Error("E_IPC_DENIED: usage.sessions is not on the desktop allowlist")), "E_IPC_DENIED");
  assert.equal(isUnavailable(Object.assign(new Error("x"), { code: "E_UNKNOWN_TYPE" })), true);
  assert.equal(isUnavailable(Object.assign(new Error("x"), { code: "E_IPC_DENIED" })), true);
  assert.equal(isUnavailable(Object.assign(new Error("x"), { code: "E_NOT_READY" })), false);
  assert.equal(isRefused(refused()), true);
});

test("responses are read defensively", () => {
  assert.deepEqual(parseUsageQuery(null), { rows: [], data_quality: [] });
  const q = parseUsageQuery({ rows: [{ key: { provider: "claude", n: 3 }, runs: "x", reported_total_tokens: 12.4 }, "junk"], data_quality: ["a", 1] });
  assert.deepEqual(q.rows[0].key, { provider: "claude" });
  assert.equal(q.rows[0].runs, 0);
  assert.equal(q.rows[0].reported_total_tokens, 12);
  assert.equal(q.rows[0].reported_input_tokens, null);
  assert.deepEqual(q.data_quality, ["a"]);
  const s = parseUsageSessions({ sessions: [SESSION, { agent_id: 4 }] });
  assert.equal(s.sessions.length, 1);
  assert.equal(s.sessions[0].provider_session_id, "abcdef-123456");
  assert.deepEqual(Object.keys(s.sessions[0].days), ["2026-12-03"]);
});

test("a session's context window follows Focus Queue's rule when the provider does not report one", () => {
  const [parsed] = parseUsageSessions({ sessions: [SESSION] }).sessions;
  assert.equal(sessionToAgent(parsed).contextWindow, 1_000_000, "peak above 200K");
  assert.equal(sessionToAgent({ ...parsed, peak_context_tokens: 150_000 }).contextWindow, 200_000);
  assert.equal(sessionToAgent({ ...parsed, context_window: 272_000 }).contextWindow, 272_000);
  assert.deepEqual(sessionToAgent(parsed).daily["2026-12-03"], { uncachedInput: 100, cacheRead: 50_000, cacheWrite: 4000, output: 900 });
});

test("the current kairosd: one query per local day and one usage.sessions call", async () => {
  const bridge = currentKairosd();
  const input = await loadAnalyticsInput(bridge, NOW, TZ);
  const queries = bridge.callsOf("usage.query");
  assert.equal(queries.length, 30);
  const windows = queries.map((c) => [c.body.from, c.body.to]).sort((a, b) => a[0] - b[0]);
  assert.equal(new Date(windows[0][0]).toISOString(), "2026-11-04T05:00:00.000Z");
  assert.equal(new Date(windows[29][1]).toISOString(), "2026-12-04T05:00:00.000Z");
  for (let i = 1; i < windows.length; i += 1) assert.equal(windows[i][0], windows[i - 1][1], "the days tile with no gap");
  // Nov 2 is the DST change, outside the window; every window here is 24 hours.
  assert.ok(windows.every(([from, to]) => to - from === 86_400_000));
  const [sessions] = bridge.callsOf("usage.sessions");
  // usage.sessions covers the widest range kairosd allows, 366 local days, so the averages see
  // agents that finished before the 30-day charts begin.
  assert.deepEqual(sessions.body, { from: Date.parse("2025-12-03T05:00:00Z"), to: Date.parse("2026-12-04T05:00:00Z"), time_zone: TZ });
  assert.ok(sessions.body.to - sessions.body.from <= SESSIONS_MAX_RANGE_MS);

  assert.equal(input.usage.state, "full");
  assert.equal(input.sessions.state, "ready");
  assert.equal(input.usage.cells.length, 4);
  assert.ok(input.usage.cells.every((c) => c.day === "2026-12-03"));

  const model = buildAnalytics(input);
  const today = model.ranges[1];
  assert.equal(today.agentTotal, 55_000);
  assert.equal(today.stepTotal, 3200);
  assert.equal(today.steps.find((r) => r.step.key === "agent_launch").estimatedAverage, 700);

  const html = render(model, 1);
  for (const text of ["Token analytics", "Where these numbers come from", "Kairos text", "CLI prompt &amp; other", "Snapshot taken when opened",
    "Agent tokens · 1d", "55K", "Daily agent usage", "Daily usage by app step", "Development steward", "Kairos text / run",
    "Average per agent", "Largest agents · today", "Dashed line: average 55K across 1 agents", "Agent&#x27;s first turn",
    "Context growth during a session", "Context windows: Claude 1.0M", "App model calls: average prompt per run",
    "Kairos text by component", "Agent launch prompt · average per launch", "scoped context", "agent a9 has no transcript",
    "Last 12 months: 55K", "Agents active in the last 12 months."]) {
    assert.ok(html.includes(text), `renders ${text}`);
  }
  assert.ok(!html.includes("Focus Queue"), "Focus Queue becomes Kairos");
  assert.ok(!html.includes(SESSIONS_NOTE) && !html.includes(STEPS_NOTE));
  assert.ok(html.includes('aria-label="Daily agent usage. Use the left and right arrow keys to read each day."'), "the day chart is keyboard-reachable");
  assert.ok(html.includes('tabindex="0"'));
});

test("the installed kairosd: per-provider rows and a plain note where new data is needed", async () => {
  const bridge = olderKairosd();
  const input = await loadAnalyticsInput(bridge, NOW, TZ);
  const queries = bridge.callsOf("usage.query");
  assert.equal(queries.length, 31, "one refused probe, then 30 per-provider days");
  assert.deepEqual(queries[0].body.group_by, FULL_GROUP_BY);
  assert.equal(input.usage.state, "legacy");
  assert.equal(input.sessions.state, "unavailable");
  assert.equal(input.usage.cells.length, 1);

  const model = buildAnalytics(input);
  assert.equal(model.ranges[7].stepTotal, 3200);
  const html = render(model);
  assert.ok(html.includes(SESSIONS_NOTE));
  assert.ok(html.includes(STEPS_NOTE));
  assert.ok(html.includes("All app steps"), "the daily app-step total still shows");
  assert.ok(html.includes("3.2K"));
  assert.ok(!html.includes("Couldn"), "no error wording");
});

test("a desktop that does not allow the requests shows notes, not errors", async () => {
  const bridge = new FakeBridge();
  bridge.on("usage.query", () => Object.assign(new Error("usage.query is not on the desktop allowlist"), { code: "E_IPC_DENIED" }));
  bridge.on("usage.sessions", () => Object.assign(new Error("usage.sessions is not on the desktop allowlist"), { code: "E_IPC_DENIED" }));
  const input = await loadAnalyticsInput(bridge, NOW, TZ);
  assert.equal(input.usage.state, "unavailable");
  assert.equal(input.sessions.state, "unavailable");
  assert.equal(bridge.callsOf("usage.query").length, 1, "no retries after the first refusal");
  const html = render(buildAnalytics(input));
  assert.ok(html.includes(USAGE_NOTE));
  assert.ok(html.includes(SESSIONS_NOTE));
});

test("other failures are reported with their message", async () => {
  const bridge = new FakeBridge();
  bridge.on("usage.query", () => Object.assign(new Error("analytics is initializing"), { code: "E_NOT_READY" }));
  bridge.on("usage.sessions", () => Object.assign(new Error("storage closed"), { code: "E_INTERNAL" }));
  const input = await loadAnalyticsInput(bridge, NOW, TZ);
  assert.equal(input.usage.state, "failed");
  assert.equal(input.sessions.state, "failed");
  const html = render(buildAnalytics(input));
  assert.ok(html.includes("Couldn&#x27;t read usage: E_NOT_READY: analytics is initializing"));
  assert.ok(html.includes("Couldn&#x27;t read agent transcripts: E_INTERNAL: storage closed"));
});

test("before the snapshot arrives, every section shows Focus Queue's empty states", () => {
  const html = renderToStaticMarkup(createElement(AnalyticsView, { model: buildAnalytics(emptyInput(NOW, TZ)), loading: true, range: 14, onRange() {}, onClose() {} }));
  for (const text of ["No agent transcript usage in this range.", "No reported model calls in this range.", "No agent transcripts to measure yet.",
    "No reported model calls yet.", "No component measurements in this range.", 'aria-label="Loading"', "Agent tokens · 14d"]) {
    assert.ok(html.includes(text), `renders ${text}`);
  }
});

test("the sessions window never exceeds kairosd's 366-day limit, even across a DST change", () => {
  for (const [tomorrow, zone] of [["2026-12-04", TZ], ["2026-03-09", TZ], ["2026-11-02", TZ], ["2026-09-07", "America/Santiago"], ["2026-04-06", "Australia/Lord_Howe"]]) {
    const w = sessionsWindow(tomorrow, zone);
    assert.ok(w.to - w.from <= SESSIONS_MAX_RANGE_MS, `${zone} ${tomorrow}`);
    assert.ok(w.to - w.from >= SESSIONS_MAX_RANGE_MS - 3_600_000, `${zone} ${tomorrow} keeps about 366 days`);
  }
});
