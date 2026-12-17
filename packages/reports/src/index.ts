// @kairos/reports: M11 (docs/modules/m11-reports.md). The engine, report kinds, schedules, and
// the storage handler module kairosd loads into the storage workers.
export const packageName = "@kairos/reports";

export * from "./types.js";
export { nextRunAt, scheduledPeriod, localDay, type ScheduleTiming } from "./schedule.js";
export { percentile, median, mean, cv, summarize, type Summary } from "./stats.js";
export { FileArtifactSink, sha256, type ArtifactSink, type WrittenArtifact } from "./artifacts.js";
export { readSuite, newest, type BenchmarkResult, type LoadedResult, type Measurement, type SuiteRead } from "./results.js";
export { generate, LATENCY_METRICS, WORKLOADS, type GenerateContext, type Provenance, type ReportDocument, type TranscriptOutcome, type TranscriptSession, type TokenTotals } from "./generate.js";
export { renderMarkdown, table } from "./render.js";
export { ReportEngine, type EngineOptions, type EngineStorage } from "./engine.js";
export { REPORTS_HANDLER_MODULE, REPORT_UPDATED_EVENT, type FinishArgs, type ScheduleSetArgs, type StartArgs, type UserData } from "./module.js";
