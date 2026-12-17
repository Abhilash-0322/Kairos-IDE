// KAI-127 lane 3: Token analytics aggregation, formatting, and day keys (Focus Queue's
// TokenAnalyticsView `AnalyticsRange.build`, `compact`, `shortDay`, and `TokenUsageDay`).
// Build first: pnpm exec tsc -b apps/desktop.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AnalyticsView, qchatTileDetail } from "../dist/renderer/settings/analytics/AnalyticsPage.js";
import { addDays, axisTicks, compact, dayKey, dayStart, recentDays, shortDay } from "../dist/renderer/settings/analytics/format.js";
import { buildAnalytics, callsLabel, cachedLabel, actualLabel, launchComponentRows, stepKeyFor, summarizeStep, IN_AGENT_TOTALS } from "../dist/renderer/settings/analytics/model.js";

const TZ = "America/New_York";
const NOW = Date.parse("2026-12-03T15:00:00Z");

const cell = (day, source, component, provider, extra = {}) => ({
  day, source, component, provider, estimated: 0, reportedInput: null, reportedOutput: null, reportedTotal: null, cached: null, runs: 0, estimatedOnlyRuns: 0, ...extra,
});
const breakdown = (cacheRead = 0, cacheWrite = 0, uncachedInput = 0, output = 0) => ({ cacheRead, cacheWrite, uncachedInput, output });
const agent = (over) => ({ id: "a", sessionId: "s", taskKey: null, title: null, provider: "claude", turns: 0, firstContext: 0, peakContext: 0, contextWindow: 200_000, totals: breakdown(), daily: {}, ...over });

export const CELLS = [
  cell("2026-12-03", "kairosd", "agent_launch", "claude", { estimated: 1000, runs: 2, estimatedOnlyRuns: 2 }),
  cell("2026-12-03", "kairosd", "scoped_context", "claude", { estimated: 1000, runs: 2, estimatedOnlyRuns: 2 }),
  cell("2026-12-02", "kairosd", "scoped_placement", "none", { estimated: 10, runs: 1, estimatedOnlyRuns: 1 }),
  cell("2026-12-01", "development", "steward_prompt", "claude", { estimated: 300, runs: 3, estimatedOnlyRuns: 3 }),
  cell("2026-12-01", "development", "provider_usage", "claude", { reportedInput: 9000, reportedOutput: 600, reportedTotal: 9600, cached: 6000, runs: 2 }),
  cell("2026-11-20", "contract_generator", "generator_prompt", "codex", { estimated: 2000, runs: 1, estimatedOnlyRuns: 1 }),
  cell("2026-11-20", "contract_generator", "provider_usage", "codex", { reportedInput: 5000, reportedOutput: 1000, reportedTotal: 6000, runs: 1 }),
];

export const AGENTS = [
  agent({ id: "a1", sessionId: "aaaa-111111", taskKey: "KAI-1", title: "Lane one", provider: "claude", turns: 10, firstContext: 30_000, peakContext: 150_000, contextWindow: 200_000,
    totals: breakdown(100_000, 10_000, 1000, 5000), daily: { "2026-12-03": breakdown(1000, 100, 10, 50), "2026-11-25": breakdown(5000, 0, 0, 0) } }),
  agent({ id: "a2", sessionId: "bbbb-222222", taskKey: "KAI-2", provider: "codex", turns: 4, firstContext: 20_000, peakContext: 300_000, contextWindow: 272_000,
    totals: breakdown(0, 0, 40_000, 2000), daily: { "2026-12-02": breakdown(0, 0, 2000, 200) } }),
];

export const fullInput = (over = {}) => ({
  now: NOW, timeZone: TZ,
  usage: { state: "full", cells: CELLS, message: null, dataQuality: [] },
  sessions: { state: "ready", agents: AGENTS, message: null, dataQuality: ["1 agent has no transcript"], filesRead: 3 },
  ...over,
});

test("compact abbreviates like Focus Queue: 950, 48K, 1.2M, 3.4B", () => {
  assert.equal(compact(0), "0");
  assert.equal(compact(950), "950");
  assert.equal(compact(1500), "1.5K");
  assert.equal(compact(9_999), "10.0K");
  assert.equal(compact(48_000), "48K");
  assert.equal(compact(1_234_567), "1.2M");
  assert.equal(compact(3_400_000_000), "3.4B");
  assert.equal(compact(-2_500), "-2.5K");
});

test("day keys follow the given time zone, oldest first, ending today", () => {
  // 02:00 UTC on Dec 4 is still Dec 3 in New York.
  assert.equal(dayKey(Date.parse("2026-12-04T02:00:00Z"), TZ), "2026-12-03");
  assert.equal(dayKey(Date.parse("2026-12-04T02:00:00Z"), "UTC"), "2026-12-04");
  assert.deepEqual(recentDays(3, NOW, TZ), ["2026-12-01", "2026-12-02", "2026-12-03"]);
  assert.deepEqual(recentDays(1, NOW, TZ), ["2026-12-03"]);
  assert.deepEqual(recentDays(0, NOW, TZ), []);
  assert.equal(recentDays(30, NOW, TZ)[0], "2026-11-04");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2026-03-01", -1), "2026-02-28");
  assert.equal(shortDay("2026-12-03"), "12/3");
  assert.equal(shortDay("bad"), "bad");
});

test("a day starts at local midnight, across DST changes", () => {
  assert.equal(new Date(dayStart("2026-12-03", TZ)).toISOString(), "2026-12-03T05:00:00.000Z");
  assert.equal(new Date(dayStart("2026-03-08", TZ)).toISOString(), "2026-03-08T05:00:00.000Z");
  assert.equal(new Date(dayStart("2026-03-09", TZ)).toISOString(), "2026-03-09T04:00:00.000Z");
  assert.equal(new Date(dayStart("2026-11-02", TZ)).toISOString(), "2026-11-02T05:00:00.000Z");
  assert.equal(new Date(dayStart("2026-12-03", "Asia/Kolkata")).toISOString(), "2026-12-02T18:30:00.000Z");
  assert.equal(new Date(dayStart("2026-12-03", "UTC")).toISOString(), "2026-12-03T00:00:00.000Z");
  // America/Santiago: DST starts at midnight (00:00 does not exist) and ends at midnight.
  assert.equal(new Date(dayStart("2026-09-06", "America/Santiago")).toISOString(), "2026-09-06T04:00:00.000Z");
  assert.equal(dayKey(dayStart("2026-09-06", "America/Santiago"), "America/Santiago"), "2026-09-06");
  assert.equal(new Date(dayStart("2026-09-07", "America/Santiago")).toISOString(), "2026-09-07T03:00:00.000Z");
  assert.equal(new Date(dayStart("2026-04-05", "America/Santiago")).toISOString(), "2026-04-05T04:00:00.000Z");
});

test("axis ticks are round and cover the maximum", () => {
  assert.deepEqual(axisTicks(0), [0]);
  assert.deepEqual(axisTicks(100), [0, 25, 50, 75, 100]);
  assert.deepEqual(axisTicks(9600), [0, 2500, 5000, 7500, 10000]);
  assert.deepEqual(axisTicks(3), [0, 1, 2, 3]);
});

test("rows map to Kairos's steps by source and component", () => {
  assert.equal(stepKeyFor("kairosd", "agent_launch"), "agent_launch");
  assert.equal(stepKeyFor("kairosd", "scoped_context"), "agent_launch");
  assert.equal(stepKeyFor("kairosd", "scoped_placement"), "data_placement");
  assert.equal(stepKeyFor("extraction", "x"), "extraction");
  assert.equal(stepKeyFor("development", "provider_usage"), "development");
  assert.equal(stepKeyFor("contract_generator", "generator_prompt"), "contract_generator");
  assert.equal(stepKeyFor("hook", "provider_turn"), "agent_turns");
  assert.equal(stepKeyFor("placement", "x"), "placement");
  assert.equal(stepKeyFor("mystery", "x"), "source:mystery");
});

test("launch text is the larger of agent_launch and its parts, never their sum", () => {
  const launch = CELLS.filter((c) => c.source === "kairosd" && c.component !== "scoped_placement");
  const s = summarizeStep(launch, "agent_launch");
  assert.equal(s.attempts, 2);
  assert.equal(s.estimatedTotal, 1000);
  assert.equal(s.estimatedAverage, 500);
  assert.equal(s.actualTotal, null);
  const parts = summarizeStep([...launch, cell("2026-12-03", "kairosd", "brief", "claude", { estimated: 600, runs: 2, estimatedOnlyRuns: 2 })], "agent_launch");
  assert.equal(parts.estimatedTotal, 1600, "parts larger than agent_launch win");
});

test("every range is built once, with its days, agents, and step rows", () => {
  const model = buildAnalytics(fullInput());
  assert.deepEqual(Object.keys(model.ranges).map(Number), [1, 7, 14, 30]);
  assert.deepEqual(model.ranges[1].days, ["2026-12-03"]);
  assert.equal(model.ranges[7].days.length, 7);
  assert.equal(model.ranges[30].days[0], "2026-11-04");

  // Agents: a1 has 1,160 tokens on Dec 3 in the 7-day range; a2 has 2,200 on Dec 2.
  const week = model.ranges[7];
  assert.deepEqual(week.agents.map((a) => [a.agent.id, a.total]), [["a2", 2200], ["a1", 1160]]);
  assert.equal(week.agentTotal, 3360);
  assert.equal(week.agentAverage, 1680);
  assert.equal(model.ranges[14].agentTotal, 8360, "Nov 25 joins in the 14-day range");
  assert.equal(model.ranges[1].agents.length, 1);

  // Daily agent series: cache read, cache write, uncached input, output.
  assert.deepEqual(week.agentDaily.series.map((s) => s.title), ["Cache read", "Cache write", "Uncached input", "Output"]);
  assert.deepEqual(week.agentDaily.values[6], [1000, 100, 10, 50]);
  assert.deepEqual(week.agentDaily.values[5], [0, 0, 2000, 200]);

  // Step rows in Focus Queue's order; optional steps that were never recorded are left out.
  assert.deepEqual(week.steps.map((r) => r.step.title), ["Agent launch prompt", "Development steward", "Contract generator", "Data placement"]);
  const [launch, dev, contracts, placement] = week.steps;
  assert.equal(callsLabel(launch), "2");
  assert.equal(actualLabel(launch), IN_AGENT_TOTALS);
  assert.equal(launch.estimatedAverage, 500);
  assert.equal(callsLabel(dev), "2 / 3");
  assert.equal(actualLabel(dev), "9.6K");
  assert.equal(dev.actualAverage, 4800);
  assert.equal(cachedLabel(dev), "62%");
  assert.equal(dev.estimatedAverage, 100);
  assert.equal(callsLabel(contracts), "0 / 0");
  assert.equal(actualLabel(contracts), "—");
  // Data placement is text saved into project data, not a model call.
  assert.equal(callsLabel(placement), "1");
  assert.equal(actualLabel(placement), "—");
  assert.equal(placement.step.modelCall, false);
  assert.equal(week.stepTotal, 9600);
  assert.equal(model.ranges[14].stepTotal, 15600);
  assert.equal(callsLabel(model.ranges[14].steps[2]), "1 / 1");

  // Step chart: one series per model-call step, the actual total on each day.
  assert.deepEqual(week.stepDaily.series.map((s) => s.key), ["development", "contract_generator"]);
  assert.deepEqual(week.stepDaily.values[4], [9600, 0]);
});

test("averages per agent and per provider, and the largest agents", () => {
  const model = buildAnalytics(fullInput());
  assert.equal(model.agentCount, 2);
  assert.equal(model.yearAverage, Math.floor((116_000 + 42_000) / 2));
  assert.equal(model.averageStart, 25_000);
  assert.deepEqual(model.providers.map((p) => [p.title, p.agents, p.avgTotal, p.avgTurns, p.avgStart, p.avgPeak]),
    [["Claude", 1, 116_000, 10, 30_000, 150_000], ["Codex", 1, 42_000, 4, 20_000, 300_000]]);
  const largest = model.ranges[7].largest;
  assert.deepEqual(largest.chart.rows.map((r) => r.label), ["KAI-2 · 222222", "KAI-1 · 111111"]);
  assert.equal(largest.average, 1680);
  assert.equal(largest.count, 2);
  const many = buildAnalytics(fullInput({ sessions: { state: "ready", agents: Array.from({ length: 12 }, (_, i) => agent({ id: `x${i}`, sessionId: `s${i}`, daily: { "2026-12-03": breakdown(i + 1) } })), message: null, dataQuality: [], filesRead: 0 } }));
  assert.equal(many.ranges[1].largest.chart.rows.length, 8, "top 8 only");
  assert.equal(many.ranges[1].largest.count, 12, "the average covers every active agent");
});

test("the first turn splits into Kairos text, instruction files, and the CLI's own prompt", () => {
  const model = buildAnalytics(fullInput());
  assert.deepEqual(model.firstTurn.series.map((s) => s.title), ["Kairos text", "AGENTS.md / CLAUDE.md files", "CLI system prompt, tools & other"]);
  assert.deepEqual(model.firstTurn.rows.map((r) => [r.label, r.segments]), [["Claude", [500, 0, 29_500]], ["Codex", [0, 0, 20_000]]]);
  // Kairos text never exceeds what the provider reported.
  const small = buildAnalytics(fullInput({ sessions: { ...fullInput().sessions, agents: [agent({ firstContext: 300 })] } }));
  assert.deepEqual(small.firstTurn.rows[0].segments, [300, 0, 0]);
  assert.deepEqual(model.growth.rows.map((r) => [r.label, r.segments]), [["Claude", [30_000, 0]], ["", [0, 150_000]], ["Codex", [20_000, 0]], ["", [0, 300_000]]]);
  assert.equal(model.contextWindows, "Claude 200K · Codex 272K");
});

test("app model calls: average prompt per run, and launch components per launch", () => {
  const model = buildAnalytics(fullInput());
  assert.deepEqual(model.ranges[14].callBreakdown.rows.map((r) => [r.label, r.segments]),
    [["Development steward", [100, 4400, 300]], ["Contract generator", [2000, 3000, 1000]]]);
  // agent_launch is the whole launch text and scoped_context is part of it: the card shows the part
  // once, and agent_launch only for what the parts leave over, so it agrees with the step table.
  assert.deepEqual(model.ranges[1].launchComponents, [{ key: "scoped_context", label: "scoped_context", tokens: 500 }]);
  assert.equal(model.ranges[1].launchComponents.reduce((s, r) => s + r.tokens, 0), model.ranges[1].steps[0].estimatedAverage);
  assert.deepEqual(model.ranges[1].commandComponents, []);
});

test("an older kairosd: per-provider rows give one app-step series and no step table", () => {
  const legacyCells = [cell("2026-12-01", "*", "*", "claude", { estimated: 300, reportedTotal: 9600, runs: 5 }), cell("2026-12-03", "*", "*", "claude", { estimated: 2000, runs: 2 })];
  const model = buildAnalytics(fullInput({ usage: { state: "legacy", cells: legacyCells, message: null, dataQuality: [] } }));
  const week = model.ranges[7];
  assert.deepEqual(week.steps, []);
  assert.deepEqual(week.stepDaily.series.map((s) => s.title), ["All app steps"]);
  assert.deepEqual(week.stepDaily.values.map((v) => v[0]), [0, 0, 0, 0, 9600, 0, 0]);
  assert.equal(week.stepTotal, 9600);
  assert.deepEqual(model.firstTurn.rows[0].segments, [0, 0, 30_000], "no launch text without components");
});

test("no data: every range is empty, never undefined", () => {
  const model = buildAnalytics({ now: NOW, timeZone: TZ, usage: { state: "unavailable", cells: [], message: "x", dataQuality: [] }, sessions: { state: "unavailable", agents: [], message: "y", dataQuality: [], filesRead: 0 } });
  for (const n of [1, 7, 14, 30]) {
    assert.equal(model.ranges[n].agentTotal, 0);
    assert.equal(model.ranges[n].agentDaily.values.length, n);
  }
  assert.equal(model.averageStart, 0);
  assert.deepEqual(model.providers, []);
});

test("launch component rows: parts, then whatever agent_launch has beyond them", () => {
  const launch = (component, estimated) => cell("2026-12-03", "kairosd", component, "claude", { estimated, runs: 2, estimatedOnlyRuns: 2 });
  assert.deepEqual(launchComponentRows([launch("agent_launch", 3000), launch("scoped_context", 1000)], 2),
    [{ key: "agent_launch", label: "other_launch_text", tokens: 1000 }, { key: "scoped_context", label: "scoped_context", tokens: 500 }]);
  assert.deepEqual(launchComponentRows([launch("agent_launch", 3000)], 2), [{ key: "agent_launch", label: "launch_prompt", tokens: 1500 }]);
  assert.deepEqual(launchComponentRows([launch("agent_launch", 1000), launch("scoped_context", 1200), launch("instruction_files", 900)], 2),
    [{ key: "scoped_context", label: "scoped_context", tokens: 600 }], "instruction files are not Kairos text");
  assert.deepEqual(launchComponentRows([], 0), []);
});

// KAI-180: QChat's own section: the watcher, the Orchestrator chat, and the App assistant.
const QCHAT_CELLS = [
  cell("2026-12-03", "qchat_watch", "turn_prompt", "claude", { estimated: 6000, runs: 2, estimatedOnlyRuns: 2 }),
  cell("2026-12-03", "qchat_watch", "provider_usage", "claude", { reportedInput: 80_000, reportedOutput: 2000, reportedTotal: 82_000, cached: 70_000, runs: 2 }),
  cell("2026-12-02", "qchat_orchestrator", "turn_prompt", "claude", { estimated: 4000, runs: 1, estimatedOnlyRuns: 1 }),
  cell("2026-12-02", "qchat_orchestrator", "provider_usage", "claude", { reportedInput: 15_000, reportedOutput: 3000, reportedTotal: 18_000, cached: 9000, runs: 1 }),
  cell("2026-12-03", "qchat_assistant", "turn_prompt", "codex", { estimated: 1000, runs: 1, estimatedOnlyRuns: 1 }),
];

test("KAI-180: QChat turns get their own rows by mode, and stay out of the app steps", () => {
  assert.equal(stepKeyFor("qchat_watch", "turn_prompt"), "qchat_watch");
  assert.equal(stepKeyFor("qchat_orchestrator", "provider_usage"), "qchat_orchestrator");
  assert.equal(stepKeyFor("qchat_assistant", "provider_usage"), "qchat_assistant");
  const model = buildAnalytics(fullInput({ usage: { state: "full", cells: [...CELLS, ...QCHAT_CELLS], message: null, dataQuality: [] } }));
  const week = model.ranges[7];
  assert.deepEqual(week.steps.map((r) => r.step.title), ["Agent launch prompt", "Development steward", "Contract generator", "Data placement"], "the app-step table is unchanged");
  assert.equal(week.stepTotal, 9600, "App model calls leave QChat out");
  assert.deepEqual(week.stepDaily.series.map((s) => s.key), ["development", "contract_generator"]);

  assert.deepEqual(week.qchat.map((r) => [r.step.title, callsLabel(r), actualLabel(r), r.actualAverage, cachedLabel(r), r.estimatedAverage]), [
    ["Watcher (experimental)", "2 / 2", "82K", 41_000, "85%", 3000],
    ["Orchestrator", "1 / 1", "18K", 18_000, "50%", 4000],
    ["App assistant", "0 / 1", "—", null, "—", 1000],
  ]);
  assert.equal(week.qchatTotal, 100_000);
  assert.deepEqual(week.qchatDaily.series.map((s) => s.title), ["Watcher (experimental)", "Orchestrator", "App assistant"]);
  assert.deepEqual(week.qchatDaily.values.slice(-2), [[0, 18_000, 0], [82_000, 0, 0]]);
  assert.equal(model.ranges[1].qchatTotal, 82_000, "today only");
  assert.deepEqual(week.qchatBreakdown.rows.map((r) => [r.label, r.segments]), [["Watcher (experimental)", [3000, 37_000, 1000]], ["Orchestrator", [4000, 11_000, 3000]]]);

  const legacy = buildAnalytics(fullInput({ usage: { state: "legacy", cells: [cell("2026-12-03", "*", "*", "claude", { reportedTotal: 9600, runs: 5 })], message: null, dataQuality: [] } }));
  assert.deepEqual(legacy.ranges[7].qchat, [], "an older kairosd cannot split QChat out");
  assert.equal(legacy.ranges[7].qchatTotal, 0);
});

test("KAI-180: the page shows the QChat section, its tile, and its empty state", () => {
  const render = (model, range) => renderToStaticMarkup(createElement(AnalyticsView, { model, loading: false, range, onRange() {}, onClose() {} }));
  const html = render(buildAnalytics(fullInput({ usage: { state: "full", cells: [...CELLS, ...QCHAT_CELLS], message: null, dataQuality: [] } })), 7);
  for (const text of ["QChat usage", "Daily QChat usage", "Watcher", "Orchestrator", "App assistant", "QChat · 7d", "100K", "4 turns · watcher 82%",
    "Actual / turn", "Kairos text / turn", "Share", "82%", "18%", "Average prompt per turn", "A stopped turn counts what its provider reported"]) {
    assert.ok(html.includes(text), `renders ${text}`);
  }
  const empty = render(buildAnalytics(fullInput()), 7);
  assert.ok(empty.includes("No QChat turns in this range."));
  assert.ok(empty.includes("0 turns"));
  assert.equal(qchatTileDetail([]), "0 turns");
});
