// KAI-127 lane 3: Token analytics aggregation, ported from Focus Queue's TokenAnalyticsView.swift
// (`AnalyticsRange.build`, `TokenStep`, the launch and call breakdowns) and PromptUsageMetrics.swift
// (`PromptUsageSummary`). Pure: `buildAnalytics` runs once when the page opens and precomputes every
// range, so switching the range or hovering a chart never refetches or rescans.
//
// Inputs are kairosd's own aggregates, not Focus Queue's raw events: `usage.query` rows for each
// local day, grouped by source, component, and provider (or by provider only on an older kairosd),
// and `usage.sessions` for per-agent transcript usage.
import { joinDisplayParts } from "@kairos/domain/format-status";
import { addDays, compact, MAX_RANGE, RANGE_OPTIONS, recentDays, type RangeDays } from "./format.js";

// ---- inputs ---------------------------------------------------------------------------------

/** One `usage.query` row for one local day. On an older kairosd, source and component are LEGACY_KEY. */
export interface UsageCell {
  day: string;
  source: string;
  component: string;
  provider: string;
  estimated: number;
  reportedInput: number | null;
  reportedOutput: number | null;
  reportedTotal: number | null;
  cached: number | null;
  runs: number;
  estimatedOnlyRuns: number;
}

/** Source and component on a cell from a kairosd that cannot group by them. */
export const LEGACY_KEY = "*";

export interface Breakdown {
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export const EMPTY_BREAKDOWN: Readonly<Breakdown> = Object.freeze({ uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
export const breakdownTotal = (b: Breakdown): number => b.uncachedInput + b.cacheRead + b.cacheWrite + b.output;
const addBreakdown = (a: Breakdown, b: Breakdown): Breakdown => ({
  uncachedInput: a.uncachedInput + b.uncachedInput, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite, output: a.output + b.output,
});

/** One agent's transcript usage (Focus Queue's AgentSessionUsage). */
export interface AgentUsage {
  id: string;
  sessionId: string;
  taskKey: string | null;
  title: string | null;
  provider: string;
  turns: number;
  firstContext: number;
  peakContext: number;
  contextWindow: number;
  totals: Breakdown;
  /** Keyed by local day (`YYYY-MM-DD`), subagents included. */
  daily: Record<string, Breakdown>;
}

/**
 * - full: `usage.query` grouped by source, component, and provider.
 * - legacy: an older kairosd refused source and component; rows are per provider only.
 * - unavailable: the request is unknown to kairosd or not allowed by this desktop.
 * - failed: any other error; `message` says what.
 */
export type UsageState = "full" | "legacy" | "unavailable" | "failed";
export type SessionsState = "ready" | "unavailable" | "failed";

export interface AnalyticsInput {
  now: number;
  timeZone: string;
  usage: { state: UsageState; cells: UsageCell[]; message: string | null; dataQuality: string[] };
  sessions: { state: SessionsState; agents: AgentUsage[]; message: string | null; dataQuality: string[]; filesRead: number };
}

// ---- series and steps -----------------------------------------------------------------------

/** A palette slot (0–7, Focus Queue's validated categorical palette) or the muted text color. */
export type Slot = number | "muted";

export interface Series {
  key: string;
  title: string;
  slot: Slot;
}

/** How the provider processed agent tokens (Focus Queue's TokenKind), in its stacking order. */
export const TOKEN_KINDS: readonly (Series & { value(b: Breakdown): number })[] = [
  { key: "cache_read", title: "Cache read", slot: 0, value: (b) => b.cacheRead },
  { key: "cache_write", title: "Cache write", slot: 1, value: (b) => b.cacheWrite },
  { key: "uncached_input", title: "Uncached input", slot: 2, value: (b) => b.uncachedInput },
  { key: "output", title: "Output", slot: 3, value: (b) => b.output },
];

/** Focus Queue's ContextPart, with "Focus Queue text" renamed "Kairos text". */
export const CONTEXT_PARTS = {
  kairos: { key: "kairos", title: "Kairos text", slot: 0 },
  instructionFiles: { key: "instruction_files", title: "AGENTS.md / CLAUDE.md files", slot: 2 },
  provider: { key: "provider", title: "CLI system prompt, tools & other", slot: 1 },
  output: { key: "output", title: "Model output", slot: 3 },
} as const satisfies Record<string, Series>;
export const LAUNCH_PARTS: readonly Series[] = [CONTEXT_PARTS.kairos, CONTEXT_PARTS.instructionFiles, CONTEXT_PARTS.provider];
export const CALL_PARTS: readonly Series[] = [CONTEXT_PARTS.kairos, CONTEXT_PARTS.provider, CONTEXT_PARTS.output];
export const GROWTH_SERIES: readonly Series[] = [
  { key: "start", title: "Starting context", slot: 0 },
  { key: "peak", title: "Peak context", slot: 1 },
];

/**
 * One step Kairos spends tokens on (Focus Queue's TokenStep). `inAgentTotals` steps run inside an
 * agent session, so their actual tokens are already in the agent totals; the rest are model calls
 * Kairos makes on its own. `optional` steps are listed only once kairosd has recorded them.
 */
export interface TokenStep extends Series {
  detail: string;
  inAgentTotals: boolean;
  /** A model call Kairos makes on its own: charted, and counted in "App model calls". */
  modelCall: boolean;
  optional: boolean;
}

/** Shown instead of an actual total when a step's tokens live inside agent sessions. */
export const IN_AGENT_TOTALS = "in agent totals";

/**
 * What kairosd records (grep of `source` and `component` in services/kairosd/src and
 * packages/analytics/src/event.ts, KAI-127):
 * - source `kairosd`: `agent_launch` (all Kairos-provided launch text) and `scoped_context` (the
 *   task-data block inside it), one pair per launch; `scoped_placement`, one per placed fact.
 * - source `development` (development/tools/steward.ts): `steward_prompt` and `provider_usage`.
 * - source `contract_generator` (development/tools/contracts.ts): `generator_prompt` and `provider_usage`.
 * The optional steps keep Focus Queue's source names, so they appear once kairosd records them.
 */
export const TOKEN_STEPS: readonly TokenStep[] = [
  { key: "agent_launch", title: "Agent launch prompt", slot: "muted", inAgentTotals: true, modelCall: false, optional: false,
    detail: "Task data, plans, and instructions Kairos adds to an agent's launch prompt. Counted inside agent session totals." },
  { key: "agent_command", title: "Agent commands", slot: "muted", inAgentTotals: true, modelCall: false, optional: true,
    detail: "Output of Kairos commands an agent runs. Counted inside agent session totals." },
  { key: "agent_turns", title: "Agent turns", slot: "muted", inAgentTotals: true, modelCall: false, optional: true,
    detail: "Provider usage reports for agent turns. Counted inside agent session totals." },
  { key: "placement", title: "Task placement", slot: 0, inAgentTotals: false, modelCall: true, optional: true,
    detail: "Matches a new request to an open task or proposes a new one." },
  { key: "development", title: "Development steward", slot: 6, inAgentTotals: false, modelCall: true, optional: false,
    detail: "Links a project's new tasks and files to development-process steps, outside agent sessions." },
  { key: "contract_generator", title: "Contract generator", slot: 4, inAgentTotals: false, modelCall: true, optional: false,
    detail: "Drafts a project's engineering and orchestrator contracts from its planning documents, on demand." },
  { key: "extraction", title: "Data extraction", slot: 3, inAgentTotals: false, modelCall: true, optional: true,
    detail: "Reviews a prompt for durable facts to save." },
  // M10 section 5 rule 5: one `scoped_placement` row per fact the P4 `project` stage writes into a
  // task's or project's data, with only the fact's length; provider and model are null. It is text,
  // not a model call: it reaches agents later inside the launch prompt's task data.
  { key: "data_placement", title: "Data placement", slot: "muted", inAgentTotals: false, modelCall: false, optional: false,
    detail: "Facts saved into a task's or project's data. Kairos records each fact's length, not a model call; agents read the facts in their launch prompt's task data." },
];

/**
 * KAI-180: QChat turns, by mode (services/kairosd/src/qchat/service.ts QCHAT_USAGE_SOURCES). Each
 * started turn records `turn_prompt` (the prompt Kairos built) and `provider_usage` (the tokens its
 * provider reported). They have their own section, so the app-step table and "App model calls"
 * leave them out.
 */
export const QCHAT_STEPS: readonly TokenStep[] = [
  { key: "qchat_watch", title: "Watcher (experimental)", slot: 2, inAgentTotals: false, modelCall: true, optional: false,
    detail: "Orchestrator turns Kairos starts on its own when a supervised agent stops (Watch on)." },
  { key: "qchat_orchestrator", title: "Orchestrator", slot: 1, inAgentTotals: false, modelCall: true, optional: false,
    detail: "Orchestrator turns you send, in the Orchestrator tab or a task's chat." },
  { key: "qchat_assistant", title: "App assistant", slot: 5, inAgentTotals: false, modelCall: true, optional: false,
    detail: "Turns in QChat's other tabs: questions about Kairos, its settings, and open tasks." },
];
const QCHAT_SOURCES: ReadonlySet<string> = new Set(QCHAT_STEPS.map((s) => s.key));

/** The kairosd source that records agent launches and data placement. */
export const KAIROSD_SOURCE = "kairosd";
const LAUNCH_COMPONENT = "agent_launch";
/** Launch components that estimate the provider's instruction files rather than Kairos text. */
const INSTRUCTION_FILE_COMPONENTS: ReadonlySet<string> = new Set(["instruction_files", "provider_file_estimate"]);
const SOURCE_STEPS: Readonly<Record<string, string>> = {
  placement: "placement", development: "development", contract_generator: "contract_generator",
  extraction: "extraction", agent_command: "agent_command",
};
const EXTRA_SLOTS = [1, 2, 5, 7];

/** The step a `usage.query` row belongs to; an unknown source gets a step of its own. */
export function stepKeyFor(source: string, component: string): string {
  if (component === "provider_turn") return "agent_turns";
  if (source === KAIROSD_SOURCE) return component === "scoped_placement" ? "data_placement" : "agent_launch";
  if (QCHAT_SOURCES.has(source)) return source;
  return SOURCE_STEPS[source] ?? `source:${source}`;
}

function stepsFor(cells: readonly UsageCell[]): TokenStep[] {
  const seen = new Set(cells.map((c) => stepKeyFor(c.source, c.component)));
  const known = TOKEN_STEPS.filter((s) => !s.optional || seen.has(s.key));
  const extra = [...seen].filter((k) => k.startsWith("source:")).sort().map((key, i): TokenStep => {
    const source = key.slice("source:".length);
    return { key, title: source.replaceAll("_", " "), slot: EXTRA_SLOTS[i % EXTRA_SLOTS.length] ?? 7, inAgentTotals: false, modelCall: true, optional: true,
      detail: `Model calls kairosd records under source “${source}”.` };
  });
  return [...known, ...extra];
}

// ---- step summaries (PromptUsageSummary) ----------------------------------------------------

export interface StepSummary {
  /** Runs with a provider report. */
  reportedRuns: number;
  /** Every run, reported or not. */
  attempts: number;
  actualTotal: number | null;
  actualAverage: number | null;
  reportedInput: number;
  reportedOutput: number;
  /** Prompt-cache input inside `actualTotal`. */
  cachedInput: number;
  /** Kairos's own text, chars/4, summed over runs. */
  estimatedTotal: number;
  estimatedAverage: number;
}

/**
 * Sums one step's rows. kairosd counts runs per row, and a run's prompt and its provider report
 * sit on different components, so attempts and reported runs are the largest per component. For
 * agent launches, `agent_launch` already measures all Kairos-provided text; its parts (such as
 * `scoped_context`) are pieces of it, so the launch text is the larger of the two, never the sum.
 */
export function summarizeStep(cells: readonly UsageCell[], stepKey: string): StepSummary {
  const components = new Map<string, { runs: number; reported: number; estimated: number }>();
  let actualTotal: number | null = null;
  let reportedInput = 0;
  let reportedOutput = 0;
  let cachedInput = 0;
  for (const c of cells) {
    const acc = components.get(c.component) ?? { runs: 0, reported: 0, estimated: 0 };
    acc.runs += c.runs;
    acc.reported += Math.max(0, c.runs - c.estimatedOnlyRuns);
    acc.estimated += c.estimated;
    components.set(c.component, acc);
    if (c.reportedTotal !== null) actualTotal = (actualTotal ?? 0) + c.reportedTotal;
    reportedInput += c.reportedInput ?? 0;
    reportedOutput += c.reportedOutput ?? 0;
    cachedInput += c.cached ?? 0;
  }
  const all = [...components.values()];
  const attempts = Math.max(0, ...all.map((a) => a.runs));
  const reportedRuns = Math.max(0, ...all.map((a) => a.reported));
  let estimatedTotal: number;
  if (stepKey === "agent_launch") {
    const whole = components.get(LAUNCH_COMPONENT)?.estimated ?? 0;
    const parts = [...components.entries()].filter(([k]) => k !== LAUNCH_COMPONENT && !INSTRUCTION_FILE_COMPONENTS.has(k)).reduce((s, [, a]) => s + a.estimated, 0);
    estimatedTotal = Math.max(whole, parts);
  } else {
    estimatedTotal = all.reduce((s, a) => s + a.estimated, 0);
  }
  return {
    reportedRuns, attempts, actualTotal,
    actualAverage: actualTotal === null ? null : Math.floor(actualTotal / Math.max(1, reportedRuns)),
    reportedInput, reportedOutput, cachedInput, estimatedTotal,
    estimatedAverage: attempts > 0 ? Math.floor(estimatedTotal / attempts) : 0,
  };
}

export interface StepRow extends StepSummary {
  step: TokenStep;
}

/** The step table's Calls cell: "reported / attempts" for model calls, otherwise the count alone. */
export const callsLabel = (row: StepRow): string =>
  !row.step.modelCall ? row.attempts.toLocaleString("en-US") : `${row.reportedRuns.toLocaleString("en-US")} / ${row.attempts.toLocaleString("en-US")}`;
/** The share of the actual total that was prompt-cache reads or writes. */
export const cachedLabel = (row: StepRow): string =>
  row.actualTotal !== null && row.actualTotal > 0 ? `${Math.floor((row.cachedInput * 100) / row.actualTotal)}%` : "—";
export const actualLabel = (row: StepRow): string =>
  row.actualTotal !== null ? compact(row.actualTotal) : row.step.inAgentTotals ? IN_AGENT_TOTALS : "—";

// ---- chart shapes ---------------------------------------------------------------------------

/** Stacked bars per day: `values[day][series]`. */
export interface DayStack {
  days: string[];
  series: Series[];
  values: number[][];
}

/** One horizontal bar: its segments follow the chart's series, or `slot` colors a single bar. */
export interface BarRow {
  key: string;
  /** Shown left of the bar; empty for the second bar of a group. */
  label: string;
  /** Hover text. */
  title?: string;
  segments: number[];
  slot?: Slot;
  /** A value label at the bar's end. */
  valueLabel?: string;
}

export interface BarChart {
  series: Series[];
  rows: BarRow[];
}

export const dayHasTokens = (stack: DayStack): boolean => stack.values.some((day) => day.some((v) => v > 0));
export const dayTotal = (stack: DayStack, index: number): number => (stack.values[index] ?? []).reduce((s, v) => s + v, 0);

// ---- ranges ---------------------------------------------------------------------------------

export interface ActiveAgent {
  agent: AgentUsage;
  usage: Breakdown;
  total: number;
}

export interface ComponentRow {
  key: string;
  label: string;
  tokens: number;
}

/** One range, preaggregated (Focus Queue's AnalyticsRange). */
export interface AnalyticsRange {
  days: string[];
  /** Agents with tokens in the range, largest first. */
  agents: ActiveAgent[];
  agentTotal: number;
  agentAverage: number;
  agentDaily: DayStack;
  stepDaily: DayStack;
  steps: StepRow[];
  /** Actual tokens of the model calls Kairos makes on its own. */
  stepTotal: number;
  /** The 8 largest agents, with the dashed average across all active agents. */
  largest: { chart: BarChart; average: number; count: number };
  callBreakdown: BarChart;
  launchComponents: ComponentRow[];
  commandComponents: ComponentRow[];
  /** KAI-180: QChat turns by mode: the table, the daily stack, the total, and the average prompt per turn. */
  qchat: StepRow[];
  qchatDaily: DayStack;
  qchatTotal: number;
  qchatBreakdown: BarChart;
}

export interface ProviderRow {
  provider: string;
  title: string;
  slot: Slot;
  agents: number;
  avgTotal: number;
  avgTurns: number;
  avgStart: number;
  avgPeak: number;
}

export interface AnalyticsModel {
  timeZone: string;
  usageState: UsageState;
  usageMessage: string | null;
  sessionsState: SessionsState;
  sessionsMessage: string | null;
  ranges: Record<RangeDays, AnalyticsRange>;
  agentCount: number;
  yearAverage: number;
  averageStart: number;
  providers: ProviderRow[];
  firstTurn: BarChart;
  growth: BarChart;
  /** "Claude 200K or 1.0M · Codex 272K". */
  contextWindows: string;
  dataQuality: string[];
  filesRead: number;
}

export const providerTitle = (provider: string): string => (provider.length === 0 ? provider : provider[0]!.toUpperCase() + provider.slice(1).toLowerCase());
export const providerSlot = (provider: string): Slot => (provider === "claude" ? 1 : provider === "codex" ? 0 : provider === "copilot" ? 3 : provider === "gemini" || provider === "antigravity" ? 4 : 2);
/** "KAI-127 · a1b2c3" (Focus Queue's agentLabel: the task and the session id's last six). */
export const agentLabel = (agent: AgentUsage): string => joinDisplayParts([agent.taskKey ?? "—", agent.sessionId.slice(-6)]); // M20-C14: the shared separator

const average = (values: readonly number[]): number => (values.length === 0 ? 0 : Math.floor(values.reduce((s, v) => s + v, 0) / values.length));

function byProvider(agents: readonly AgentUsage[]): [string, AgentUsage[]][] {
  const groups = new Map<string, AgentUsage[]>();
  for (const a of agents) groups.set(a.provider, [...(groups.get(a.provider) ?? []), a]);
  return [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Series for the app-step chart: one per model-call step, or one total on an older kairosd. */
export const ALL_STEPS_SERIES: Series = { key: "all", title: "All app steps", slot: 0 };

function buildRange(days: string[], cells: readonly UsageCell[], agents: readonly AgentUsage[], legacy: boolean): AnalyticsRange {
  const inRange = new Set(days);
  const measured = cells.filter((c) => inRange.has(c.day));

  const active: ActiveAgent[] = agents.flatMap((agent) => {
    const usage = days.reduce<Breakdown>((sum, day) => addBreakdown(sum, agent.daily[day] ?? EMPTY_BREAKDOWN), { ...EMPTY_BREAKDOWN });
    const total = breakdownTotal(usage);
    return total > 0 ? [{ agent, usage, total }] : [];
  }).sort((a, b) => b.total - a.total || (a.agent.id < b.agent.id ? -1 : 1));
  const agentTotal = active.reduce((s, a) => s + a.total, 0);
  const agentAverage = active.length === 0 ? 0 : Math.floor(agentTotal / active.length);
  const agentDaily: DayStack = {
    days, series: TOKEN_KINDS.map(({ key, title, slot }) => ({ key, title, slot })),
    values: days.map((day) => TOKEN_KINDS.map((kind) => active.reduce((s, a) => s + kind.value(a.agent.daily[day] ?? EMPTY_BREAKDOWN), 0))),
  };

  const allSteps = legacy ? [] : stepsFor(cells);
  const byStep = new Map<string, UsageCell[]>();
  for (const c of measured) {
    const key = stepKeyFor(c.source, c.component);
    byStep.set(key, [...(byStep.get(key) ?? []), c]);
  }
  const steps: StepRow[] = allSteps.map((step) => ({ step, ...summarizeStep(byStep.get(step.key) ?? [], step.key) }));
  const callSteps = allSteps.filter((s) => s.modelCall);
  const stepSeries: Series[] = legacy ? [ALL_STEPS_SERIES] : callSteps.map(({ key, title, slot }) => ({ key, title, slot }));
  const stepDaily: DayStack = {
    days, series: stepSeries,
    values: days.map((day) => stepSeries.map((series) => measured
      .filter((c) => c.day === day && (legacy || stepKeyFor(c.source, c.component) === series.key))
      .reduce((s, c) => s + (c.reportedTotal ?? 0), 0))),
  };
  const stepTotal = legacy
    ? measured.reduce((s, c) => s + (c.reportedTotal ?? 0), 0)
    : steps.filter((r) => r.step.modelCall).reduce((s, r) => s + (r.actualTotal ?? 0), 0);

  const top = active.slice(0, 8);
  const largest = {
    chart: { series: [], rows: top.map((a): BarRow => ({ key: a.agent.id, label: agentLabel(a.agent), title: a.agent.title ?? agentLabel(a.agent), segments: [a.total], slot: providerSlot(a.agent.provider), valueLabel: compact(a.total) })) },
    average: agentAverage,
    count: active.length,
  };

  const callBreakdown = promptBreakdown(steps);

  // KAI-180: QChat, by mode. An older kairosd's per-provider rows cannot be split, so the section stays empty.
  const qchat: StepRow[] = (legacy ? [] : QCHAT_STEPS).map((step) => ({ step, ...summarizeStep(byStep.get(step.key) ?? [], step.key) }));
  const qchatDaily: DayStack = {
    days, series: QCHAT_STEPS.map(({ key, title, slot }) => ({ key, title, slot })),
    values: days.map((day) => QCHAT_STEPS.map((step) => legacy ? 0 : measured
      .filter((c) => c.day === day && stepKeyFor(c.source, c.component) === step.key)
      .reduce((s, c) => s + (c.reportedTotal ?? 0), 0))),
  };
  const qchatTotal = qchat.reduce((s, r) => s + (r.actualTotal ?? 0), 0);
  const qchatBreakdown = promptBreakdown(qchat);

  const launchRow = steps.find((r) => r.step.key === "agent_launch");
  const launchRuns = Math.max(1, launchRow?.attempts ?? 0);
  const launchComponents = launchComponentRows(byStep.get("agent_launch") ?? [], launchRuns);

  const commands = new Map<string, { calls: number; tokens: number }>();
  for (const c of byStep.get("agent_command") ?? []) {
    const acc = commands.get(c.component) ?? { calls: 0, tokens: 0 };
    acc.calls += c.runs;
    acc.tokens += c.estimated;
    commands.set(c.component, acc);
  }
  const commandComponents = [...commands.entries()]
    .map(([key, { calls, tokens }]) => ({ key, calls, perCall: Math.floor(tokens / Math.max(1, calls)) }))
    .sort((a, b) => b.calls * b.perCall - a.calls * a.perCall || (a.key < b.key ? -1 : 1))
    .map(({ key, calls, perCall }) => ({ key, label: `${key} (${calls}×)`, tokens: perCall }));

  return { days, agents: active, agentTotal, agentAverage, agentDaily, stepDaily, steps, stepTotal, largest, callBreakdown, launchComponents, commandComponents, qchat, qchatDaily, qchatTotal, qchatBreakdown };
}

/** Each reported model-call step's average prompt per run: Kairos text, the CLI's own prompt and tools, and output. */
function promptBreakdown(rows: readonly StepRow[]): BarChart {
  return {
    series: [...CALL_PARTS],
    rows: rows.filter((r) => r.step.modelCall && r.reportedRuns > 0 && r.reportedInput > 0).map((r): BarRow => {
      const input = Math.floor(r.reportedInput / r.reportedRuns);
      const output = Math.floor(r.reportedOutput / r.reportedRuns);
      const app = Math.min(input, r.estimatedAverage);
      return { key: r.step.key, label: r.step.title, title: r.step.detail, segments: [app, input - app, output] };
    }),
  };
}

/**
 * The launch prompt's parts, averaged per launch, in the step table's terms: `agent_launch` is the
 * whole Kairos-provided text, so each recorded part (such as `scoped_context`) is a row of its own
 * and `agent_launch` adds only what the parts do not cover. The rows sum to the step's launch text.
 */
export function launchComponentRows(cells: readonly UsageCell[], runs: number): ComponentRow[] {
  const byComponent = new Map<string, number>();
  for (const c of cells) {
    if (INSTRUCTION_FILE_COMPONENTS.has(c.component)) continue;
    byComponent.set(c.component, (byComponent.get(c.component) ?? 0) + c.estimated);
  }
  const whole = byComponent.get(LAUNCH_COMPONENT) ?? 0;
  byComponent.delete(LAUNCH_COMPONENT);
  const perRun = (tokens: number): number => Math.floor(tokens / Math.max(1, runs));
  const rows: ComponentRow[] = [...byComponent.entries()].map(([key, tokens]) => ({ key, label: key, tokens: perRun(tokens) }));
  const covered = [...byComponent.values()].reduce((sum, v) => sum + v, 0);
  const rest = perRun(Math.max(0, whole - covered));
  if (rest > 0) rows.push({ key: LAUNCH_COMPONENT, label: rows.length === 0 ? "launch_prompt" : "other_launch_text", tokens: rest });
  return rows.filter((r) => r.tokens > 0).sort((a, b) => b.tokens - a.tokens || (a.key < b.key ? -1 : 1));
}

/** Builds every range and the all-time views once, from one snapshot (Focus Queue's `AnalyticsRange.build`). */
export function buildAnalytics(input: AnalyticsInput): AnalyticsModel {
  const legacy = input.usage.state === "legacy";
  const cells = input.usage.cells;
  const agents = input.sessions.agents;
  const ranges = Object.fromEntries(RANGE_OPTIONS.map((n) => [n, buildRange(recentDays(n, input.now, input.timeZone), cells, agents, legacy)])) as Record<RangeDays, AnalyticsRange>;

  const groups = byProvider(agents);
  const providers: ProviderRow[] = groups.map(([provider, rows]) => ({
    provider, title: providerTitle(provider), slot: providerSlot(provider), agents: rows.length,
    avgTotal: average(rows.map((r) => breakdownTotal(r.totals))),
    avgTurns: average(rows.map((r) => r.turns)),
    avgStart: average(rows.map((r) => r.firstContext)),
    avgPeak: average(rows.map((r) => r.peakContext)),
  }));

  // The agent's first turn: Kairos's launch text and any instruction-file estimate per launch, each
  // capped by what the provider reported, and the rest is the CLI's own prompt, tools, and files.
  const launchCells = legacy ? [] : cells.filter((c) => stepKeyFor(c.source, c.component) === "agent_launch");
  const firstTurn: BarChart = {
    series: [...LAUNCH_PARTS],
    rows: groups.map(([provider, rows]): BarRow => {
      const first = average(rows.map((r) => r.firstContext));
      const mine = launchCells.filter((c) => c.provider === provider);
      const kairos = summarizeStep(mine.filter((c) => !INSTRUCTION_FILE_COMPONENTS.has(c.component)), "agent_launch");
      const files = mine.filter((c) => INSTRUCTION_FILE_COMPONENTS.has(c.component)).reduce((s, c) => s + c.estimated, 0);
      const runs = Math.max(1, kairos.attempts);
      const app = Math.min(kairos.estimatedAverage, first);
      const fileTokens = Math.min(Math.floor(files / runs), Math.max(0, first - app));
      return { key: provider, label: providerTitle(provider), segments: [app, fileTokens, Math.max(0, first - app - fileTokens)] };
    }),
  };

  const growth: BarChart = {
    series: [...GROWTH_SERIES],
    rows: groups.flatMap(([provider, rows]): BarRow[] => {
      const start = average(rows.map((r) => r.firstContext));
      const peak = average(rows.map((r) => r.peakContext));
      return [
        { key: `${provider}:start`, label: providerTitle(provider), segments: [start, 0], valueLabel: compact(start) },
        { key: `${provider}:peak`, label: "", segments: [0, peak], valueLabel: compact(peak) },
      ];
    }),
  };
  const contextWindows = joinDisplayParts(groups.map(([provider, rows]) =>
    `${providerTitle(provider)} ${[...new Set(rows.map((r) => r.contextWindow))].sort((a, b) => a - b).map(compact).join(" or ")}`));

  const starts = agents.map((a) => a.firstContext).filter((v) => v > 0);
  return {
    timeZone: input.timeZone,
    usageState: input.usage.state,
    usageMessage: input.usage.message,
    sessionsState: input.sessions.state,
    sessionsMessage: input.sessions.message,
    ranges,
    agentCount: agents.length,
    yearAverage: average(agents.map((a) => breakdownTotal(a.totals))),
    averageStart: average(starts),
    providers,
    firstTurn,
    growth,
    contextWindows,
    dataQuality: [...new Set([...input.sessions.dataQuality])],
    filesRead: input.sessions.filesRead,
  };
}

/** The window every load asks for: the 30 most recent local days, and the start of tomorrow. */
export function loadWindow(now: number, timeZone: string): { days: string[]; tomorrow: string } {
  const days = recentDays(MAX_RANGE, now, timeZone);
  return { days, tomorrow: addDays(days[days.length - 1] ?? "", 1) };
}
