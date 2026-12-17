// M11 section 3: the four report kinds. Each generator reads through the context (reader-worker
// queries, committed benchmark results, the optional transcript scan), checks the AbortSignal
// between steps, yields at P3 priority, and returns JSON data plus provenance. render.ts turns the
// JSON into Markdown, so the two artifacts never disagree.
import type { UserData } from "./module.js";
import { newest, readSuite, type LoadedResult } from "./results.js";
import { localDay } from "./schedule.js";
import { cv, median, summarize, type Summary } from "./stats.js";
import type { ReportKind, ReportPeriod, ReportScope } from "./types.js";

/** One provider session from the M10 transcript scan (counts only). */
export interface TranscriptSession {
  provider: string;
  provider_session_id: string;
  turns: number;
  first_context_tokens: number | null;
  peak_context_tokens: number | null;
  days: Record<string, { turns: number; uncached_input: number; cache_read: number; cache_write: number; output: number }>;
}

export interface TranscriptOutcome {
  sessions: TranscriptSession[];
  files_read: number;
  files_skipped: number;
  bytes_read: number;
  /** Data-quality warnings from reconciling against usage_events by provider session ID. */
  warnings: string[];
}

export interface GenerateContext {
  id: string;
  kind: ReportKind;
  scope: ReportScope;
  period: ReportPeriod;
  params: Record<string, string | number | boolean>;
  signal: AbortSignal;
  now(): number;
  query<T>(name: string, params?: unknown): Promise<T>;
  /** `benchmarks/results` of a Kairos checkout, or null when none is known. */
  resultsRoot: string | null;
  kairosCommit: string | null;
  /** The M10 transcript scan for these provider sessions; null when analytics is unavailable. */
  transcripts: ((sessions: { provider: string; provider_session_id: string }[], period: ReportPeriod) => Promise<TranscriptOutcome | null>) | null;
  /** Yields to interactive work (M11 section 4 step 2). */
  pause(): Promise<void>;
  progress(message: string): Promise<void>;
}

export interface Provenance {
  schema: "kairos.report.provenance.v1";
  generated_at: string;
  kairos_commit: string | null;
  scope: ReportScope;
  period: { from: string; to: string };
  queries: { name: string; rows: number }[];
  files: { file: string; sha256: string; commit: string; recorded_at: string; hardware: string }[];
  transcripts: { files_read: number; files_skipped: number; bytes_read: number; sessions: number } | null;
  skipped_result_files: number;
  notes: string[];
}

export interface ReportDocument {
  schema: "kairos.report.v1";
  kind: ReportKind;
  title: string;
  scope: ReportScope;
  period: { from: string; to: string };
  generated_at: string;
  provenance: Provenance;
  data: Record<string, unknown>;
}

class ProvenanceBuilder {
  readonly p: Provenance;
  constructor(ctx: GenerateContext) {
    this.p = {
      schema: "kairos.report.provenance.v1",
      generated_at: new Date(ctx.now()).toISOString(),
      kairos_commit: ctx.kairosCommit,
      scope: ctx.scope,
      period: { from: new Date(ctx.period.from).toISOString(), to: new Date(ctx.period.to).toISOString() },
      queries: [],
      files: [],
      transcripts: null,
      skipped_result_files: 0,
      notes: [],
    };
  }
  query(name: string, rows: number): void {
    this.p.queries.push({ name, rows });
  }
  file(r: LoadedResult): void {
    if (this.p.files.some((f) => f.file === r.file)) return;
    this.p.files.push({ file: r.file, sha256: r.sha256, commit: r.result.commit, recorded_at: r.result.recordedAt, hardware: r.result.hardware?.model ?? "unknown" });
  }
}

// ------------------------------------------------------------------ tokens

export interface TokenTotals {
  /** chars/4 estimates; never summed with provider-reported counts. */
  estimated_input_tokens: number;
  estimate_method: "chars/4";
  reported_input_tokens: number;
  reported_output_tokens: number;
  cached_input_tokens: number;
  provider_turns: number;
  launches: number;
}

const zeroTokens = (): TokenTotals => ({ estimated_input_tokens: 0, estimate_method: "chars/4", reported_input_tokens: 0, reported_output_tokens: 0, cached_input_tokens: 0, provider_turns: 0, launches: 0 });

type UsageRow = UserData["usage"][number];

/** M10 section 4: Claude reports cache outside input_tokens; Codex and Kimi count it as input. */
function addUsage(t: TokenTotals, u: UsageRow): void {
  t.estimated_input_tokens += u.estimated_input_tokens;
  if (u.actual_input_tokens !== null) t.reported_input_tokens += u.provider === "claude" ? u.actual_input_tokens + (u.cached_input_tokens ?? 0) : u.actual_input_tokens;
  if (u.actual_output_tokens !== null) t.reported_output_tokens += u.actual_output_tokens;
  if (u.cached_input_tokens !== null) t.cached_input_tokens += u.cached_input_tokens;
  if (u.component === "provider_turn") t.provider_turns += 1;
  if (u.component === "agent_launch") t.launches += 1;
}

// ------------------------------------------------------------------ R3 user report

interface Counts {
  agents_launched: number;
  agents_active: number;
  sessions_started: number;
  completions_verified: number;
  completions_claimed: number;
  attention_raised: number;
  attention_resolved: number;
  attention_open: number;
}

const zeroCounts = (): Counts => ({ agents_launched: 0, agents_active: 0, sessions_started: 0, completions_verified: 0, completions_claimed: 0, attention_raised: 0, attention_resolved: 0, attention_open: 0 });

async function userReport(ctx: GenerateContext, prov: ProvenanceBuilder): Promise<Record<string, unknown>> {
  const { from, to } = ctx.period;
  await ctx.progress("reading activity");
  const d = await ctx.query<UserData>("reports.user_data", { scope_type: ctx.scope.type, scope_id: ctx.scope.id, from, to });
  prov.query("reports.user_data.tasks", d.tasks.length);
  prov.query("reports.user_data.agents", d.agents.length);
  prov.query("reports.user_data.sessions", d.sessions.length);
  prov.query("reports.user_data.completions", d.completions.length);
  prov.query("reports.user_data.attention", d.attention.length);
  prov.query("reports.user_data.usage", d.usage.length);
  ctx.signal.throwIfAborted();
  await ctx.pause();

  const inPeriod = (t: number | null): boolean => t !== null && t >= from && t < to;
  const totals = { ...zeroCounts(), tokens: zeroTokens() };
  const days = new Map<string, Counts & { tokens: TokenTotals }>();
  const day = (t: number): Counts & { tokens: TokenTotals } => {
    const key = localDay(t);
    let v = days.get(key);
    if (v === undefined) days.set(key, (v = { ...zeroCounts(), tokens: zeroTokens() }));
    return v;
  };
  const tasks = new Map(
    d.tasks.map((t) => [
      t.id,
      {
        task_id: t.id,
        key: t.key,
        title: t.title,
        status: t.status,
        project_id: t.project_id,
        project_name: t.project_name,
        ...zeroCounts(),
        agents_by_stage: {} as Record<string, number>,
        sessions_by_state: {} as Record<string, number>,
        completions: [] as { id: string; agent_id: string; evidence: "verified" | "claimed"; review_state: string; validation_artifacts: number; at: string }[],
        attention_by_kind: {} as Record<string, number>,
        tokens: zeroTokens(),
      },
    ]),
  );
  const bump = (key: keyof Counts, taskId: string | null, at: number | null): void => {
    totals[key] += 1;
    if (taskId !== null) {
      const t = tasks.get(taskId);
      if (t !== undefined) t[key] += 1;
    }
    if (at !== null) day(at)[key] += 1;
  };
  for (const a of d.agents) {
    if (inPeriod(a.created_at)) bump("agents_launched", a.task_id, a.created_at);
    if (a.updated_at >= from) {
      bump("agents_active", a.task_id, null);
      const t = tasks.get(a.task_id);
      if (t !== undefined) t.agents_by_stage[a.stage] = (t.agents_by_stage[a.stage] ?? 0) + 1;
    }
  }
  for (const s of d.sessions) {
    if (inPeriod(s.created_at)) bump("sessions_started", s.task_id, s.created_at);
    const t = tasks.get(s.task_id);
    if (t !== undefined) t.sessions_by_state[s.state] = (t.sessions_by_state[s.state] ?? 0) + 1;
  }
  for (const c of d.completions) {
    // PRD review workflow: an unverified completion is a claim, never counted as done.
    const evidence = c.verified === 1 ? "verified" : "claimed";
    bump(evidence === "verified" ? "completions_verified" : "completions_claimed", c.task_id, c.created_at);
    tasks.get(c.task_id)?.completions.push({ id: c.id, agent_id: c.agent_id, evidence, review_state: c.review_state, validation_artifacts: c.validation_count, at: new Date(c.created_at).toISOString() });
  }
  for (const x of d.attention) {
    if (inPeriod(x.raised_at)) {
      bump("attention_raised", x.task_id, x.raised_at);
      const t = x.task_id === null ? undefined : tasks.get(x.task_id);
      if (t !== undefined) t.attention_by_kind[x.kind] = (t.attention_by_kind[x.kind] ?? 0) + 1;
    }
    if (inPeriod(x.resolved_at)) bump("attention_resolved", x.task_id, x.resolved_at);
    if (x.resolved_at === null || x.resolved_at >= to) bump("attention_open", x.task_id, null);
  }
  for (const u of d.usage) {
    addUsage(totals.tokens, u);
    addUsage(day(u.day_ts).tokens, u);
    if (u.task_id !== null) {
      const t = tasks.get(u.task_id);
      if (t !== undefined) addUsage(t.tokens, u);
    }
  }
  ctx.signal.throwIfAborted();
  await ctx.pause();

  // Transcript-side usage (P5's second path) for the agents in scope, with reconciliation warnings.
  let transcripts: Record<string, unknown> | null = null;
  const dataQuality: string[] = [];
  if (ctx.transcripts !== null) {
    await ctx.progress("scanning transcripts");
    const wanted = d.agents.filter((a) => a.provider_session_id !== null).map((a) => ({ provider: a.provider, provider_session_id: a.provider_session_id as string }));
    const outcome = wanted.length === 0 ? null : await ctx.transcripts(wanted, ctx.period);
    if (outcome !== null) {
      prov.p.transcripts = { files_read: outcome.files_read, files_skipped: outcome.files_skipped, bytes_read: outcome.bytes_read, sessions: outcome.sessions.length };
      const byDay: Record<string, { turns: number; uncached_input: number; cache_read: number; cache_write: number; output: number }> = {};
      const firstDay = localDay(from);
      const lastDay = localDay(Math.max(from, to - 1));
      for (const s of outcome.sessions) {
        for (const [k, v] of Object.entries(s.days)) {
          if (k < firstDay || k > lastDay) continue;
          const b = (byDay[k] ??= { turns: 0, uncached_input: 0, cache_read: 0, cache_write: 0, output: 0 });
          b.turns += v.turns;
          b.uncached_input += v.uncached_input;
          b.cache_read += v.cache_read;
          b.cache_write += v.cache_write;
          b.output += v.output;
        }
      }
      transcripts = { sessions: outcome.sessions.length, by_day: byDay };
      dataQuality.push(...outcome.warnings);
    }
  } else prov.p.notes.push("transcript scan unavailable: analytics is not loaded");

  const projects = new Map<string, { project_id: string; name: string; tasks: number } & Counts & { tokens: TokenTotals }>();
  for (const t of tasks.values()) {
    let p = projects.get(t.project_id);
    if (p === undefined) projects.set(t.project_id, (p = { project_id: t.project_id, name: t.project_name, tasks: 0, ...zeroCounts(), tokens: zeroTokens() }));
    p.tasks += 1;
    for (const k of Object.keys(zeroCounts()) as (keyof Counts)[]) p[k] += t[k];
    for (const k of ["estimated_input_tokens", "reported_input_tokens", "reported_output_tokens", "cached_input_tokens", "provider_turns", "launches"] as const) p.tokens[k] += t.tokens[k];
  }
  return {
    totals: { tasks: tasks.size, ...totals },
    projects: [...projects.values()].sort((a, b) => a.name.localeCompare(b.name)),
    tasks: [...tasks.values()],
    days: [...days.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => ({ day: k, ...v })),
    transcripts,
    data_quality: dataQuality,
  };
}

// ------------------------------------------------------------------ benchmark readers

function measurementRows(r: LoadedResult): { name: string; unit: string; labels: Record<string, unknown>; summary: Summary; median: number | null; cv: number | null }[] {
  return r.result.measurements.map((m) => ({ name: m.name, unit: m.unit, labels: m.labels ?? {}, summary: summarize(m.samples), median: median(m.samples), cv: cv(m.samples) }));
}

const resultHeader = (r: LoadedResult) => ({
  file: r.file,
  commit: r.result.commit,
  recorded_at: r.result.recordedAt,
  hardware: r.result.hardware?.model ?? "unknown",
  platform: `${r.result.platform?.os ?? "?"} ${r.result.platform?.osVersion ?? ""} ${r.result.platform?.arch ?? ""}`.trim(),
  power: r.result.powerMode?.source ?? "unknown",
  variance: r.result.variance,
  // KAI-117: "quiet" (the Mac16,8 quiet preflight passed), "busy" (a night run with agents or load
  // present; never quiet-window evidence), "unchecked", or "unrecorded" for older results.
  quiet_state: r.result.labels?.["quietState"] ?? "unrecorded",
  labels: r.result.labels ?? {},
});

async function suite(ctx: GenerateContext, prov: ProvenanceBuilder, name: string): Promise<LoadedResult[]> {
  if (ctx.resultsRoot === null) {
    prov.p.notes.push(`no benchmark results directory: ${name} rows are unmeasured`);
    return [];
  }
  const read = await readSuite(ctx.resultsRoot, name, ctx.signal);
  prov.p.skipped_result_files += read.skipped;
  return read.results;
}

// ------------------------------------------------------------------ R1 token usage

async function tokenReport(ctx: GenerateContext, prov: ProvenanceBuilder): Promise<Record<string, unknown>> {
  await ctx.progress("reading usage");
  const rows = await ctx.query<(UsageRow & { characters: number; project_id: string | null })[]>("reports.usage_rows", { scope_type: ctx.scope.type, scope_id: ctx.scope.id, from: ctx.period.from, to: ctx.period.to });
  prov.query("reports.usage_rows", rows.length);
  ctx.signal.throwIfAborted();
  const byProviderModel = new Map<string, TokenTotals & { provider: string; model: string }>();
  const overheadByDay = new Map<string, number[]>();
  let cacheRead = 0;
  let reportedInput = 0;
  for (const u of rows) {
    const key = `${u.provider ?? "none"}\u0000${u.model ?? "none"}`;
    let t = byProviderModel.get(key);
    if (t === undefined) byProviderModel.set(key, (t = { provider: u.provider ?? "none", model: u.model ?? "none", ...zeroTokens() }));
    addUsage(t, u);
    if (u.actual_input_tokens !== null) {
      reportedInput += u.provider === "claude" ? u.actual_input_tokens + (u.cached_input_tokens ?? 0) : u.actual_input_tokens;
      cacheRead += u.cached_input_tokens ?? 0;
    }
    // Kairos's own per-launch context overhead: the scoped context each launch injects (B1).
    if (u.component === "scoped_context") {
      const k = localDay(u.day_ts);
      let list = overheadByDay.get(k);
      if (list === undefined) overheadByDay.set(k, (list = []));
      list.push(u.estimated_input_tokens);
    }
  }
  await ctx.pause();
  await ctx.progress("reading token benchmarks");
  const results = await suite(ctx, prov, "token-usage");
  const latest = newest(results);
  if (latest !== null) prov.file(latest);
  const history = results.map((r) => {
    prov.file(r);
    const overhead = r.result.measurements.filter((m) => /overhead/.test(m.name));
    return { recorded_at: r.result.recordedAt, commit: r.result.commit, file: r.file, overhead: overhead.map((m) => ({ name: m.name, labels: m.labels ?? {}, median: median(m.samples) })) };
  });
  const xTarget = typeof ctx.params["x_tokens"] === "number" ? (ctx.params["x_tokens"] as number) : 800;
  return {
    live: {
      by_provider_model: [...byProviderModel.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model)),
      cache_hit_rate: reportedInput === 0 ? null : cacheRead / reportedInput,
      launch_overhead_by_day: [...overheadByDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([d, v]) => ({ day: d, launches: v.length, mean_estimated_tokens: v.reduce((a, b) => a + b, 0) / v.length, x_target: xTarget })),
    },
    benchmark: latest === null ? null : { ...resultHeader(latest), measurements: measurementRows(latest) },
    history,
    x_target_tokens: xTarget,
  };
}

// ------------------------------------------------------------------ R2 performance

async function performanceReport(ctx: GenerateContext, prov: ProvenanceBuilder): Promise<Record<string, unknown>> {
  await ctx.progress("reading the budget suite");
  const results = await suite(ctx, prov, "budget-suite");
  const latest = newest(results);
  if (latest === null) return { evaluation: null, rows: [], row_dispositions: {}, unmeasured: [] };
  prov.file(latest);
  // benchmarks/budget/lib/evaluate-lib.mjs: one measurement per measured check; labels carry the
  // row, budget, statistic and its value, the disposition, and the source result with its hash.
  const rows = latest.result.measurements.map((m) => {
    const l = m.labels ?? {};
    const value = l["value"] === undefined ? median(m.samples) : Number(l["value"]);
    return {
      row: String(l["row"] ?? m.name),
      check: String(l["check"] ?? m.name),
      unit: String(l["unit"] ?? m.unit),
      budget: l["budget"] ?? null,
      statistic: l["statistic"] ?? "median",
      value: Number.isFinite(value) ? value : null,
      disposition: String(l["disposition"] ?? "unknown"),
      proxy: l["proxy"] ?? null,
      quiet_state: l["quietState"] ?? "unrecorded",
      n: m.samples.length,
      source: l["source"] ?? null,
      source_sha256: l["sourceSha256"] ?? null,
      source_commit: l["sourceCommit"] ?? null,
      note: l["note"] ?? null,
    };
  });
  const json = (v: unknown): unknown => {
    try {
      return typeof v === "string" ? (JSON.parse(v) as unknown) : null;
    } catch {
      return null;
    }
  };
  const top = latest.result.labels ?? {};
  // The evaluation itself is never stamped; its machine state is its measured checks' sources'.
  const states = new Set(rows.map((r) => String(r.quiet_state)));
  const quiet_state = states.size === 0 ? "unrecorded" : states.size === 1 ? [...states][0] : states.has("busy") ? "busy" : "mixed";
  return { evaluation: { ...resultHeader(latest), quiet_state }, rows, row_dispositions: json(top["rowDispositions"]) ?? {}, unmeasured: json(top["unmeasured"]) ?? [], result: top["result"] ?? null };
}

// ------------------------------------------------------------------ R4 latency

export const LATENCY_METRICS = ["input_to_echo", "event_to_display", "reconnect_to_usable", "snapshot_install"] as const;
export const WORKLOADS = ["1", "10", "30"] as const;

async function latencyReport(ctx: GenerateContext, prov: ProvenanceBuilder): Promise<Record<string, unknown>> {
  await ctx.progress("reading latency results");
  const results = await suite(ctx, prov, "latency");
  const workloads = WORKLOADS.map((sessions) => {
    const r = newest(results, { sessions });
    if (r === null) return { sessions: Number(sessions), result: null, metrics: LATENCY_METRICS.map((name) => ({ name, unit: "ms", summary: summarize([]), method: null, disposition: "unmeasured" })) };
    prov.file(r);
    return {
      sessions: Number(sessions),
      result: resultHeader(r),
      metrics: LATENCY_METRICS.map((name) => {
        const m = r.result.measurements.find((x) => x.name === name);
        const labels = { ...(r.result.labels ?? {}), ...(m?.labels ?? {}) };
        return { name, unit: m?.unit ?? "ms", summary: summarize(m?.samples ?? []), method: labels["method"] ?? null, disposition: m === undefined ? "unmeasured" : String(labels["disposition"] ?? "measured") };
      }),
    };
  });
  return { workloads };
}

const TITLES: Record<ReportKind, string> = {
  token_usage: "Token usage (R1)",
  performance: "Performance budgets (R2)",
  user: "Activity report (R3)",
  latency: "Latency (R4)",
};

export async function generate(ctx: GenerateContext): Promise<ReportDocument> {
  const prov = new ProvenanceBuilder(ctx);
  ctx.signal.throwIfAborted();
  const data =
    ctx.kind === "user" ? await userReport(ctx, prov)
    : ctx.kind === "token_usage" ? await tokenReport(ctx, prov)
    : ctx.kind === "performance" ? await performanceReport(ctx, prov)
    : await latencyReport(ctx, prov);
  ctx.signal.throwIfAborted();
  return {
    schema: "kairos.report.v1",
    kind: ctx.kind,
    title: TITLES[ctx.kind],
    scope: ctx.scope,
    period: prov.p.period,
    generated_at: prov.p.generated_at,
    provenance: prov.p,
    data,
  };
}
