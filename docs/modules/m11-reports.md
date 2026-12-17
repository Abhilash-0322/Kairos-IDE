# M11: Reports

**Status:** draft 2026-12-02 (KAI-117), written from master plan §3 M11, P5, P6, §5.2 and MVP rows R1 to R4, and implemented against this draft (`packages/reports`, `services/kairosd/src/reports/`, `apps/cli/src/report.ts`, migration `0015-reports`, `reports.schema.json`). Thresholds marked `[MP]` are the master plan's; every other number is `[Proposed]`. No threshold in this file is a measurement.

**Authority.** The [master plan](../technical-design-master-plan.md) wins over this file. A departure is recorded as a Focus Queue decision on KAI-117 and lands in the master plan in the same change once approved.

**Scope.** Outline 4.2 to 4.6: the reports engine, the `reports` and `report_schedules` tables, the `report.*` KSP group, the `kairos report` CLI, and the four report kinds. Outline 4.1 (the transcript-side usage scan) is M10's and is specified in [M10](m10-analytics.md) section 13; this file only consumes it.

**Depends on.** [M10](m10-analytics.md) for `usage_events`, aggregates and the transcript scan. [M4](m4-ksp.md) for the request classes, receipts and `event.subscribe`. M5 for the writer and reader workers. [M8](m8-task-agent.md) and [M20](m20-attention.md) for completions and attention records. M7 (the library, KAI-115) for report artifacts once it lands (section 6).

## 1. Purpose

M11 turns stored state and committed benchmark results into reports a person can read and a machine can compare. It is an owned subsystem, not a set of ad-hoc queries: every report is a run with a lifecycle, a receipt, provenance, and an unread flag, ported from Focus Queue's daily-report worker (`DailyReportHistory.swift`).

## 2. Owned state

| State | Where | Notes |
|---|---|---|
| Report runs | `reports` table | One row per run, any kind. Lifecycle in section 4. |
| Schedules | `report_schedules` table | Daily or weekly, local time. Section 5. |
| Report artifacts | `<support>/reports/<yyyy-mm-dd>/<run-id>.md` and `.json` | Markdown for people, JSON for machines. The row stores the SHA-256 and byte size of both. |
| Benchmark results | `benchmarks/results/<suite>/` in the repository | Read only. Owned by the suites (section 7); M11 never writes them. |

`reports` columns: `id` (UUIDv7), `kind`, `scope_type` (`all`, `project`, `task`), `scope_id`, `period_from`, `period_to` (Unix ms, `[from, to)`), `params_json`, `trigger` (`on_demand`, `scheduled`), `schedule_id`, `phase`, `message` (≤ 500 chars), `error` (≤ 4,000 chars, the captured failure detail), `started_at`, `updated_at`, `finished_at`, `artifact_path`, `artifact_sha256`, `artifact_bytes`, `data_sha256`, `provenance_json`, `viewed_at`, `revision`.

## 3. Report kinds

| Kind | Row | Inputs | Output |
|---|---|---|---|
| `token_usage` | R1 | `usage.query` aggregates for the period, the M10 transcript scan, the newest `token-usage` benchmark result | Per-fixture estimated vs provider-reported tokens; Kairos per-launch context overhead; cache hit rate; B1's X-token average over time; data-quality warnings |
| `performance` | R2 | The newest `budget-suite` evaluation and the results it names | The §5.2 table: each row's budget `[MP]`, measured value, disposition (section 7.2), variance, commit, hardware |
| `user` | R3 | `tasks`, `agents`, `sessions`, `completions`, `attention`, `usage_events`, the transcript scan | Per task, per project, per day: agent activity, completions with evidence status, attention events, token spend |
| `latency` | R4 | The newest `latency` results at 1, 10 and 30 sessions | p50, p95, p99 for input-to-echo, committed-event-to-display, reconnect-to-usable and snapshot install, each with workload size, hardware and method |

Every kind writes the same two artifacts. The JSON artifact has `{ schema: "kairos.report.v1", kind, scope, period, generated_at, provenance, data }`. The Markdown artifact is rendered from that JSON only, so the two never disagree.

**Percentiles.** Nearest-rank on the raw samples: `p(q) = sorted[ceil(q × n) − 1]`. Reports compute them from `measurements[].samples`; a harness's own summary is never trusted over the samples.

**Claims vs verified outcomes (PRD review workflow).** A completion appears with its `verified` flag and `review_state`; an unverified claim is labeled "claimed" and never counted as done. Estimated tokens are labeled `chars/4` and never summed with provider-reported tokens.

## 4. Run lifecycle (P6)

1. `report.generate` validates the request, inserts a `running` row with its receipt in one transaction, appends `report.updated`, and answers at once with the row. Generation continues in the background.
2. The generator runs at P3 priority (master plan §5.4: metrics and reports run below interactive input, visible views, user commands and agent work). Queries go to the reader worker; file scans are async and yield between files; it checks an `AbortSignal` between steps. It never holds the writer between steps.
3. On success it writes both artifacts (temporary file, fsync, rename), then sets `completed`, `finished_at`, hashes and provenance, and appends `report.updated`. A completed run is unread until `report.mark_read`.
4. On error it sets `failed` and stores the error text, capped at 4,000 characters.
5. `report.cancel` aborts a running run; it ends `interrupted` with message `cancelled`. Cancelling a run that already finished answers it unchanged with `cancelled: false` (idempotent, no error). A run still `running` when kairosd stops ends `interrupted` (`coordinator stopped`); one found `running` at start was cut off by a crash and ends `interrupted` (`coordinator restarted`).
6. At most one run per `(kind, scope_type, scope_id)` is `running`; a second `report.generate` for the same key answers the running row (no duplicate work). At most 2 runs execute at once `[Proposed]`; others wait in `running` with message `queued`.

**Provenance.** `provenance_json` lists every input: the SQL queries' names and row counts, the period, each benchmark result file with its path, commit, and SHA-256, the transcript scan's file count and byte total, and the Kairos commit that generated the report. A reader can tell exactly what a number rests on.

**Never blocks interactive work.** M11-C4 (section 10) proves a request answered during generation is not slower than the bound with no report running.

## 5. Schedules (R3)

A schedule names a kind, scope, cadence (`daily` or `weekly` with a weekday), and a local time (`at_minute`, 0 to 1439). kairosd keeps one timer for the earliest `next_run_at`. A scheduled run's period is the previous full local day (daily) or the previous seven local days (weekly). When kairosd was not running at `next_run_at`, it runs the missed schedule once at startup (no backfill of more than one run) and moves `next_run_at` forward. A scheduled run is the same run as an on-demand one, with `trigger: "scheduled"`.

## 6. Artifacts and the library

Until M7 (the library, KAI-115) lands, artifacts live under `<support>/reports/` with their hashes in the row. The engine writes through an `ArtifactSink` interface; the library adapter replaces the file sink when M7 exposes its commit API, and the row's `artifact_path` then names the library entry. This is a sequencing gap, not a design change: P6's "commit report artifact (hash manifest)" holds either way.

## 7. Benchmark suites (R1, R2, R4)

Every suite writes one `result.v1` file per run (`benchmarks/result-schema/`), with commit, platform, hardware, power mode, fixture digest and variance, to `benchmarks/results/<suite>/<yyyy-mm-dd>-<lane>-<short-sha>[-hhmmss].json`. Measurements run only through `pnpm run heavy`, inside the night quiet window (after 22:00) on Mac16,8, with the expected end logged first; a daytime run is a dry run and never evidence.

### 7.1 `token-usage` (R1)

`benchmarks/tokens/r1.mjs`. Fixtures: the KAI-009 launch scenarios (`empty`, `typical`, `saturated`) and synthetic, counts-only provider transcripts (`labels.fixtureKind: synthetic-counts-only`). Real recorded numbers come only from `--store`/`--transcripts` runs over the operator's own data (`labels.source: local-store`) and never become committed fixtures, so fixtures stay deterministic and private. Today the launch manifest's `prompt_characters` equals `scoped_context_characters`; there is no separate prompt-addition count yet, and only a provider session's first launch pairs with a first-context figure. Per fixture: estimated input tokens (chars/4), provider-reported input, output, cache read and cache write, and the cache hit rate `cache_read / (uncached_input + cache_read + cache_write)`. Kairos per-launch context overhead: the scoped-context and prompt-addition characters each launch injects (from the launch usage manifest), estimated and, where a transcript pairs with the launch, the reported first-context tokens. Labels carry the X-token target `[MP]` (provisional 800).

### 7.2 `budget-suite` (R2)

`benchmarks/budget/suite.mjs` runs the harness plan (`benchmarks/budget/plan.json`) and `benchmarks/budget/evaluate.mjs` evaluates the newest committed result of every §5.2 row against `benchmarks/budget/budgets.json`, a verbatim copy of the §5.2 table `[MP]` that only changes with the master plan. Each row gets one disposition:

| Disposition | Meaning |
|---|---|
| `met` | Within budget |
| `band` | Over budget, within 2× (the maintainer 2026-11-18: lenient pass band) |
| `tuning` | Over 2× budget; logged as a tuning item, not a failure |
| `regression` | Worse than the previous committed result on the same hardware by more than its noise allowance (section 7.4) |
| `unmeasured` | No committed result yet |
| `proxy` | Only a proxy or lower-bound result exists; never satisfies a budget |
| `invalid` | The newest result for the row fails validation |

Dispositions are assigned per check (a row such as idle CPU at 1, 10 and 30 sessions has three checks); the row takes its worst. A correctness check that has never passed is `tuning`, not a regression. The evaluator exits 1 when any check is `regression` or `invalid`. Budget misses alone never fail it, and no budget ever changes after a result appears (master plan §5.2).

### 7.3 `latency` (R4)

`benchmarks/latency/run.mjs --sessions 1|10|30` starts a real PTY host and kairosd in a temporary support directory, connects as a KSP client, and measures with `performance.now()` (monotonic) and a correlation ID per sample:

- **input-to-echo:** `terminal.input` of a unique marker to the first output frame that contains it, on the focused session, while the other sessions produce output.
- **committed-event-to-display:** the mutating client's arrival time of the response carrying a fresh receipt (the commit point on the client's monotonic clock; `receipt.committed_at` is another process's wall clock) to the matching `event` frame on a second subscribed client.
- **reconnect-to-usable:** from the client socket's destruction (so connecting is included) to a new connection's `hello`, `session.attach` in snapshot mode, the snapshot installed into a headless terminal, and the input lease taken back.
- **snapshot install:** `terminal.snapshot` request to a snapshot applied to a headless terminal model.

Renderer paint on a 60 Hz display is not in this harness: rows measured below the renderer carry `labels.disposition: "proxy"`, as KAI-011's proxy rule requires. Result files carry a `-s<N>` suffix so the three workload sizes of one night and commit never collide. `pnpm run heavy` runs jobs under `taskpolicy -b`, which slows scheduling and disk syncs, so night numbers are pessimistic; the result records it in `labels.taskPolicy`.

**Known tuning item (KAI-117 smoke runs, 2026-12-02).** kairosd wakes its event hub only from a 1,000 ms poll (`services/kairosd/src/ksp/events.ts`); no Mutation commit calls `eventHub.notify()`. Committed-event-to-display therefore sits near the poll interval (smoke p95 about 950 ms against the 300 ms target). The fix is local to kairosd (notify after each committed Mutation) and is recorded as a tuning item, not a gate failure.

### 7.4 Regression rule

A check regresses when its new statistic (the median for timings; the check's own statistic, such as the mean or a pass rate, otherwise) is worse than the previous committed one on the same `hardware.model` by more than `max(10%, 2 × the larger CV × value)` `[Proposed]`. A result flagged unstable (variance over 0.10, KAI-011 SC4) can neither regress a check nor clear one: regression compares the newest stable result with the stable one before it. Open risk: comparing only with the previous result lets a regression clear once a similar result is committed after it; comparing with the best of the last few results would close that.

## 8. Endpoints (`report.*`, group Reports)

| Type | Class | Request | Response |
|---|---|---|---|
| `report.generate` | Mutation | `{ command_id, kind, scope?, period?, params? }` | `{ report: ReportRun }` |
| `report.cancel` | Mutation | `{ command_id, report_id }` | `{ report: ReportRun }` |
| `report.mark_read` | Mutation | `{ command_id, report_id }` | `{ report: ReportRun }` |
| `report.list` | Query | `{ kind?, unread_only?, limit? }` | `{ reports: ReportRun[], unread: number }` |
| `report.get` | Query | `{ report_id, content? }` | `{ report: ReportRun, markdown?, data? }` |
| `report.schedule_set` | Mutation | `{ command_id, schedule }` | `{ schedule: ReportSchedule }` |
| `report.schedule_delete` | Mutation | `{ command_id, schedule_id }` | `{}` |
| `report.schedules` | Query | `{}` | `{ schedules: ReportSchedule[] }` |

`report.schedule_set` with a `schedule.id` updates that schedule. On an update, an omitted optional field (`scope`, `params`, `enabled`) keeps its stored value; only a value the request sends changes it. A new schedule (no `id`) takes the defaults: scope `all`, no params, enabled. This is the outline 2.3 preservation rule ([M4](m4-ksp.md) section 4.2): an older client that does not send a field cannot reset a value a newer client set. `weekday` follows `cadence` and is always sent.

Roles: `desktop` and `cli`; no hook grants; never remote in this version (`remote_access: null`), because remote reads would need M12 project scoping of report contents. Events: `report.updated` on the `report` aggregate with `{ report_id, kind, phase, unread }` after every phase or message change and `mark_read`; `report.schedule_updated` on the `report_schedule` aggregate. Errors: `E_INVALID_ARGUMENT` (bad kind, scope, period or params), `E_NOT_FOUND` (unknown run, schedule, or scoped project or task), `E_STORAGE` (`report.get` with `content` when the artifact no longer matches its recorded hash).

CLI: `kairos report generate <kind> [--task <id>|--project <id>] [--from --to] [--x-tokens <n>] [--wait]`, `kairos report list [--kind] [--unread]`, `kairos report show <id> [--json]`, `kairos report cancel <id>`, `kairos report read <id>`, `kairos report schedule set <kind> (--daily HH:MM | --weekly <0-6> HH:MM) | delete <id> | list`.

## 9. Failure behavior

- A report failure never affects other requests: it ends `failed` with its error and nothing else changes.
- Missing inputs are not failures: a kind with no benchmark result renders "unmeasured" for that row.
- The transcript scan skips unreadable files and counts them in provenance.
- Artifact write failure (disk full) ends `failed`; no partial artifact is left behind.

## 10. Success criteria

| ID | Criterion | Proof | Gate |
|---|---|---|---|
| M11-C1 | Every kind completes on a seeded store and writes Markdown and JSON whose hashes match the row | Unit + kairosd test | 4.2 |
| M11-C2 | A cancelled run ends `interrupted`; a run running at restart ends `interrupted` | kairosd test | 4.2 |
| M11-C3 | Unread: a completed run is unread until `mark_read`; `report.list` counts it | kairosd test | 4.2 |
| M11-C4 | `task.list` answers during generation within its normal bound | kairosd test with a slowed generator | 4.2 |
| M11-C5 | Provenance names every input file with its SHA-256 | Unit | 4.2 |
| M11-C6 | R1 result: per-fixture estimated vs reported tokens, per-launch overhead, commit, platform, variance | Committed night result | 4.3 |
| M11-C7 | R2 suite evaluates every §5.2 row and exits 1 on a seeded regression, 0 on a seeded budget miss | Unit + committed night evaluation | 4.4 |
| M11-C8 | R3 user report covers activity, completions with evidence status, attention, token spend per task/project/day; schedules run and catch up once | kairosd test | 4.5 |
| M11-C9 | R4 p50/p95/p99 for the four latencies at 1/10/30 sessions | Committed night result + latency report | 4.6 |
| M11-C10 | No prompt, transcript or terminal text enters a report | Canary test | 4.2 |

## 11. Master plan trace

| Master plan | Section here |
|---|---|
| M11 purpose, owns, report kinds | 1, 2, 3 |
| M11 rules: cancelable, P3, never blocks, provenance | 4 |
| P6 sequence and interrupt/failure recording | 4 |
| R1, R2, R3, R4 | 7.1, 7.2, 3 and 5, 7.3 |
| §5.2 budget table | 7.2 |

## 12. Open questions

- Q1: when M7 exposes its commit API, should old file artifacts migrate into the library? Proposed: yes, once, on first start after M7 lands.
- Q2: the renderer-side input-to-echo (60 Hz display, master plan §5.2 row 2) needs the desktop app under automation; the R4 harness measures to the KSP client and labels it a proxy until then.
- Q3: the quiet-state preflight (`benchmarks/preflight/mac16-8-policy.json`) refuses while any agent process (claude, tmux, Focus Queue) runs, which is the normal state of the reference Mac. `benchmarks/budget/suite.mjs --record-preflight` records the preflight before and after each part without refusing, and stamps every result with `labels.quietState` (`quiet`, `busy`, `unchecked`); the performance and latency reports show a Machine column and never present a `busy` row as quiet-window evidence.
- Q4: a desktop Reports panel (the P6 "report panel event") is not built yet; `report.updated` events are emitted for it. Reports are read through the CLI and the Markdown artifacts until then.
