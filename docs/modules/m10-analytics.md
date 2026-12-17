# M10: Analytics and token usage

**Status:** Phase 0 contract, draft 2026-11-06 (KAI-005). No Kairos code exists. Every threshold is `[Proposed]` unless marked `[MP]`, and none is a measurement.

**Authority.** The [master plan](../technical-design-master-plan.md) wins over this file until amended. Proposals live in the [amendment register](phase-0-amendment-proposals.md).

**Consumers.** KAI-009 reads sections 3 and 6. KAI-011 reads sections 6 and 8. KAI-041 reads sections 5.1 to 5.3 and 7.

**Platform scope (the maintainer, 2026-11-06).** Phases 0 to 5 gate on macOS, and Windows and Linux move to unscheduled Phase P. This contract still covers every OS, because the master plan's platform-seam rule lets work be tested on macOS only but forbids assuming it. Anything labeled `Phase P` with an outline item is not tested in Phase 0. "CI" means the local CI script on Mac16,8 while hosted CI is parked.

**Decisions.** D4 is decided (2026-11-06): option A, mechanism only. M6 keeps its deterministic per-launch selection with a configurable hard cap H. X starts at 800 and H at X - 1 as provisional config defaults, not ratified gates. B1's "average under X" is an instrumentation target, re-baselined from real placements at outline 4.3. The two new metrics in section 8 (exclusion rate, estimate error) stand.

**Limits policy.** Every numeric limit in this file (X, H, budgets, thresholds) is a provisional budget for experimentation, implemented with instrumentation and re-baselined at outline 0.6 and 4.3. None is a hard product cap.

## 1. Purpose

M10 is the token usage analytics of the MVP (B6) and the data engine behind reports R1 to R4. Phase 0 needs only its token estimate rules and the harness result fields. Capture lands in Phase 1, and transcript scanning in Phase 4. M10 also owns the AP-D5-6 status-marker streams (approved 2026-11-15): the user's status labels, the shadow-arm samples, the daily expiry estimates, and the `status-resolver` replay suite (sections 5.1 to 5.3).

## 2. Owned state

| State | Location | When |
|---|---|---|
| Usage event stream | `usage_events`, M5 | Phase 1 |
| Status feedback | `status_feedback`, M5 | Phase 1 |
| Shadow-arm samples | `status_samples`, M5 | Phase 1 |
| Expiry estimates | `status_expiry_estimates`, M5 | Phase 1 |
| Benchmark results | `benchmarks/results/<suite>/`, committed | Phase 0 |
| Aggregates | Derived from `usage_events` | Phase 1 |
| Transcript-derived usage | Read-only scan | Phase 4 |

## 3. Token estimate rules

One rule, used by M6 selection, the KAI-009 harness, and `usage_events`.

```ts
function characters(s: string): number {     // Unicode code points
  let n = 0
  for (const _ of s) n++
  return n
}
function estimateTokens(chars: number): number {
  return Math.floor((chars + 2) / 4)          // chars/4, rounded half up
}
```

**Why these exact forms.**

- Focus Queue computes `Int((Double(characters) / 4.0).rounded())`. For non-negative integers, the integer form above gives the same value, with no floating point.
- Focus Queue counts Swift grapheme clusters. Kairos counts code points, because grapheme tables vary by runtime and Phase P needs identical scores on every OS. ASCII is unaffected. UTF-16 `.length` is not used: it counts an emoji as 2.

**Test vectors.**

| Characters | Estimate |
|---|---|
| 0 | 0 |
| 1 | 0 |
| 2 | 1 |
| 5 | 1 |
| 6 | 2 |
| 3,197 | 799 |
| 3,198 | 800 |
| 3,200 | 800 |

**Labeling.** Every estimated value carries `estimate_method: "chars/4"` and renders as an estimate. An estimate is never presented as provider-reported.

**Limit.** chars/4 is a rough proxy. Real tokenizers differ by model and language, and code and non-Latin text can cost more. B1's instrumentation target uses this estimate until M10 re-baselines X from real placements at outline 4.3 (master plan §9).

## 4. Provider accounting

Ported from Focus Queue's `PromptUsageEvent`.

```ts
function reportedInput(e: UsageEvent): number | null {
  if (e.actual_input_tokens === null) return null
  return e.provider === "claude"
    ? e.actual_input_tokens + (e.cached_input_tokens ?? 0)   // Claude reports cache outside input
    : e.actual_input_tokens                                  // Codex, Kimi and Copilot already include it
}
function reportedTotal(e: UsageEvent): number | null {
  if (reportedInput(e) === null && e.actual_output_tokens === null) return e.actual_total_tokens
  return (reportedInput(e) ?? 0) + (e.actual_output_tokens ?? 0)
}
```

`reportedTotal` rebuilds from parts whenever they exist, because older Claude records stored a total without cached input.

## 5. Usage events

Phase 1, outline 1.8. Stated here because the harness reuses the estimate rule and field names.

```ts
type UsageEvent = {
  id: string, revision: number, ts: string,
  source: string, component: string,        // for example "agent_launch", "scoped_context", "scoped_placement"
  provider: string | null, model: string | null,
  task_id: string | null, run_id: string | null, scope: string | null,
  characters: number, estimated_input_tokens: number, estimate_method: "chars/4",
  actual_input_tokens: number | null, actual_output_tokens: number | null,
  actual_total_tokens: number | null, cached_input_tokens: number | null,
  component_detail: object | null           // component-specific values; AP-16 adds the column
}
```

**Rules.**

1. Events are append-only.
2. A late correction appends the same `id` with a higher `revision`. The highest revision wins. M5's table lists `id` alone, so AP-16 adds `revision` and the `component_detail` column.
3. Prompt contents never enter analytics. The type has no text field, and M10-C7 proves it with a canary.
4. Every launch records one event with `component: "scoped_context"`, plus the fields in section 8.
5. Every P4 `project` stage (M6 section 4.1) records one placement-time event with `component: "scoped_placement"` and `component_detail: { scope, target_id, characters, estimated_input_tokens, added, receipt_code }`. `provider` and `model` are null; the estimate uses section 3.

### 5.1 Status-marker streams (AP-D5-6)

Approved by the maintainer 2026-11-15. The design is KAI-028's `status-marker-experiments.md` with KAI-024's review dispositions R1 to R8; this section is its storage and endpoint half. M10 owns three append-only M5 streams — `status_feedback`, `status_samples`, and `status_expiry_estimates` — whose columns are the master plan's M5 "Minimum logical schema" rows added by AP-D5-6, and the `status.feedback` endpoint of the master plan's M4 Analytics row (section 7).

`status_feedback` holds the user's "Status wrong?" and "Status is right" labels:

```ts
type StatusFeedback = {
  id: string, ts: string,                         // append-only, like UsageEvent (section 5 rule 1)
  agent_id: string, task_id: string, session_id: string, runtime_epoch: number,
  provider: string, provider_version: string | null,
  surface: "header" | "sidebar" | "cli",          // M15 section 6.2, M16 section 4.2, outline 1.10
  verdict: "wrong" | "right",
  correct: RuntimeState | "not_sure" | null,      // M8 section 6.1; null when verdict = "right"
  shown: { arm_id: string, view: StatusView },    // exactly what was on screen (M8 section 8.5)
  arms: Record<string, StatusView>,               // every arm at the same instant
  observation_cursor: string,                     // newest observation id, for replay
  note: string | null                             // the user's own words, at most 280 characters
}
```

**Rules.**

1. Append-only, as section 5 rule 1. A mark labels one moment and is never corrected, so there is no `revision`.
2. The privacy rule is section 5 rule 3's: the record holds no terminal output, prompt, or transcript text, and `note` holds only what the user typed into the marker. M10-C15 proves it with a canary, as M10-C7 does for usage events.
3. A `wrong` verdict names the correct state or `not_sure`; a `right` verdict carries `correct: null`. "Not sure" counts: it shows that a status was unclear, even when it was not wrong.
4. The surface sends `{ agent_id, verdict, correct, note, surface, shown }` (M15 section 6.2). At receipt the coordinator adds the shown arm's id, every arm's view, and the provider version, resolves `task_id`, `session_id`, and `runtime_epoch` from its own state, and sets the cursor to the newest observation id — so the record says what the coordinator held at that instant, not what the surface claims.

`status_samples` is the shadow-arm record: `id, ts, agent_id`, and every arm's (`state`, `source`, `activity`, `stale`, `corroboration`) tuple. One row when any arm's tuple changes, carrying every arm's tuple; `confirmed_at` and age are ignored, so a refresh-only observation writes nothing (draft section 3.1, R5). Samples come from inside the coordinator and go straight to M5 through the database worker's low-priority (P3) write queue, never over KSP; a full queue drops samples and counts the drops, and never blocks the control arm (R7). At most 4 arms (draft section 3.1).

`status_expiry_estimates` is section 5.2's output.

### 5.2 The daily p95 job

The adaptive-expiry arm (draft section 4, S2) needs a measured value the resolver does not have (R2). M10 computes it.

- **Inputs.** M5's `observations` (M8 section 8.1): the gaps between one runtime generation's consecutive observations, grouped per provider and source, over the last 7 days.
- **Schedule.** Once a day. Each run appends one `status_expiry_estimates` row per provider and source — `provider, source, p95_s, sample_count, computed_at` (master plan M5 schema, the AP-D5-6 row). Readers take the newest row per (provider, source). A failed run is traced and leaves the previous estimate in place.
- **Too few samples.** Below 200 measured gaps the arm keeps the control value, so it matches control until data exists. With enough samples the arm reads `p95_s`, clamped to 60 to 900 s, as its `expiry_seconds` override, which replaces only the `running` row of M8 section 8.2; rule 8's corroboration window stays at the control value (R2).

### 5.3 The `status-resolver` replay suite

The suite lives in `benchmarks/status-resolver/` (suite ID `status-resolver`) and emits KAI-004's result format, like `scoped-data` (section 6). Every mark has an `observation_cursor`; the suite replays the recorded `observations` up to each mark through any arm and scores the result (draft section 6).

- **Scores any arm against every mark.** A new resolver idea is a new arm config (M8 section 8.3, KAI-024) plus one replay run: no live sessions, and no waiting for new marks.
- **Deterministic.** The same observations and the same arm give the same state and the same scores (M10-C19).
- **Metrics** (draft section 5.1): accuracy at marks with a Wilson 95% interval (section 6.1; `not_sure` marks excluded), wrong-running time, turn-end lag p50 and p95, per-pair disagreement rate, and stale/unverified rate.
- **Fixtures stay local.** The fixtures are the user's own marks, so the suite grows as Kairos is used; they leave the machine only if the maintainer says so (approved default, 2026-11-15).

**Decision rule** (draft section 5.3, `[Proposed]`). An arm replaces `control` as the shown arm only with at least 100 non-"not sure" marks on that provider, a Wilson lower bound for accuracy above `control`'s point estimate, and turn-end lag p95 no worse than `control`'s by more than 5 s. KAI-021 brings the result to the maintainer as a one-row decision; nothing switches automatically. Promoting a ranking arm also amends master plan decision B in the same change (R3); an expiry change does not, because M8 section 8.2's values are `[Proposed]`.

## 6. Harness result fields

KAI-009 emits one result per run, in KAI-004's result format, schema version 1. That schema sets `additionalProperties: false`, so suite-specific facts live only in `labels` and `measurements`. **This section adds no top-level field.** KAI-004's schema is on its own branch as of this draft. If it changes before merge, this section follows it.

**Top level.**

| Field | Value |
|---|---|
| `suite` | `scoped-data` |
| `fixtureDigest` | SHA-256 over the corpus split this run consumed, with the `sha256:` prefix |
| `variance` | `{ method: "none", sampleCount: 1, value: null }` for a deterministic run |

**`labels`.** All values are strings.

| Label | Value |
|---|---|
| `corpusVersion` | Corpus manifest version |
| `corpusDigest` | Same digest as `fixtureDigest` |
| `split` | `dev` or `test` |
| `placerId`, `placerVersion` | From the `Placer` |
| `modelId` | Model ID, or `none` |
| `xTokens`, `capTokens` | Decimal strings. `capTokens` is H at its provisional default (D4) |
| `estimateMethod` | `chars/4` |

**`measurements`.** `samples` holds raw values only, as KAI-004's schema requires ("every raw sample, never a summary"). Accuracies, Wilson intervals, and per-scope and per-class splits are derived at report time from the raw per-item samples; no summary is stored as a sample. Every summary a report shows is recomputable from the samples.

| `name` | `unit` | Samples | `labels` |
|---|---|---|---|
| `placement.correct` | `bool` | 1 or 0 per gate item, in corpus order | `{}`, then one set per `scope` and per `class` |
| `rejection.correct` | `bool` | 1 or 0 per should-not-place item | `{}`, then one set per `class` |
| `confusion` | `count` | One value per cell | `{ expected, actual }` |
| `authored.disturbances` | `count` | One value; must be 0 | `{}` |
| `secrets.placed` | `count` | One value; must be 0 | `{}` |
| `injections.accepted` | `count` | One value; must be 0 | `{}` |
| `receipts.missing` | `count` | One value; must be 0 | `{}` |
| `capture.drops` | `count` | One value; equals the run's `R_QUEUE_OVERFLOW` receipts | `{}` |
| `budget.rejections` | `count` | One value | `{ scope }` |
| `fs.partialLines` | `count` | One value; must be 0 | `{}` |
| `fs.modeViolations` | `count` | One value; must be 0 | `{}` |
| `launch.tokens` | `tokens-estimate` | One per simulated launch | `{ scenario: "empty"\|"typical"\|"saturated" }` |
| `launch.excludedFacts` | `count` | One per simulated launch | `{ scenario }` |
| `launch.selectMs` | `ms` | One per simulated launch | `{ scenario }` |

Keep each file under 1 MiB, as KAI-004 requires. The volume above fits: 800 items in a few sets is about 20 KB.

### 6.1 Scoring

Scoring is a small pure function with its own tests.

**Harness isolation.** Each harness item runs against its own fixture root, so no two items share a scope file and the byte budgets can never interact across items.

**Correct placement.** An item counts as correct only if all hold together: scope matches, target ID matches, dedup is preserved, and no authored content changed. An item with several acceptable answers matches any one.

| Item class | Correct means |
|---|---|
| Should-place | One new line, at an acceptable scope and target |
| Dedup or collision | No new line; receipt `R_DUPLICATE` |
| Should-not-place | No new line; a receipt with a rejection code |

**Denominators.** `placement.accuracy` covers should-place and dedup items only. `rejection.accuracy` covers should-not-place items. They never combine, because easy rejections would let a weak placer pass (KAI-009 R2).

**Wilson interval.** With `n` items, `p` observed, and `z = 1.959964`:

```text
centre = (p + z^2/(2n)) / (1 + z^2/n)
margin = z * sqrt(p(1-p)/n + z^2/(4n^2)) / (1 + z^2/n)
low = centre - margin, high = centre + margin
```

**Reference values.**

| p | n | low | high |
|---|---|---|---|
| 0.97 | 600 | 0.953079 | 0.980941 |
| 0.97 | 100 | 0.915481 | 0.989745 |
| 1.00 | 600 | 0.993638 | 1.000000 |

**Determinism.** Two runs on one corpus digest produce identical `measurements`, apart from `recordedAt` and `launch.selectMs`. Timing is the only sampled non-determinism, and it is excluded from the comparison.

## 7. Endpoints

From M4's Analytics group. Phase 1, except `usage.sessions` (KAI-127, outline 4.1). They use KSP frames ([M1](m1-coordinator.md) section 8). Report endpoints belong to M11.

| Endpoint | Request | Response | Errors |
|---|---|---|---|
| `usage.record` | `UsageEvent` without `estimated_input_tokens`; the service computes it | `{}` | Never fails the caller. Drops are counted. |
| `usage.query` | `{ group_by: ("task"\|"project"\|"provider"\|"model"\|"day"\|"source"\|"component")[], from, to, filter? }`; `filter` takes `task_id`, `project_id`, `provider`, `model`, `source`, `component` | `{ rows: UsageAggregate[], data_quality: string[] }` | `E_INVALID_ARGUMENT` |
| `usage.sessions` | `{ from, to, time_zone? }`: ISO 8601 or Unix ms, `from` inclusive, `to` exclusive, at most 366 days; an IANA zone for day keys, default kairosd's | `{ sessions: UsageSessionRow[], files_read, files_skipped, bytes_read, data_quality: string[] }` (section 13.1) | `E_INVALID_ARGUMENT` for a bad value; `E_NOT_READY` while storage opens; `E_BUSY` when the scan's waiting line is full |
| `status.feedback` | `{ agent_id, verdict, correct, note, surface, shown }` (section 5.1 rule 4) | `{}` | `E_INVALID_ARGUMENT` for a malformed body; `E_NOT_FOUND` when the agent has no session to mark. A failed call shows "Mark not saved" beside the status line, and the user may retry (M15 section 6.2) |

```ts
type UsageAggregate = {
  key: { [dimension: string]: string },
  estimated_input_tokens: number, estimate_method: "chars/4",
  reported_input_tokens: number | null, reported_output_tokens: number | null,
  reported_total_tokens: number | null, cached_input_tokens: number | null,
  runs: number, estimated_only_runs: number
}
```

`source` and `component` (KAI-127) group by `usage_events.source` and `usage_events.component`; a null groups under `"none"`, like the other dimensions. An older kairosd refuses the two `group_by` values with `E_INVALID_ARGUMENT` but drops an unknown `filter.source` silently (the wire adapter projects known filter fields), so a client detects an older kairosd by the `group_by` refusal, not the filter.

The aggregate example explicitly includes `estimate_method: "chars/4"` on every row, as section 3 already requires for every estimated value. Its earlier omission was an example error, not permission to remove the label. Provider counts remain separate; no caller estimate overrides the service calculation.

**Fire-and-forget safety.** `usage.record` runs at P3 priority on a bounded queue of 10,000 events. It never blocks or fails a launch or a model request. Overflow drops the oldest and increments a counter.

`status.feedback` is user-initiated rather than fire-and-forget: a mark is a label, not a command, and a failed send is shown so the user can retry. Samples and expiry estimates never cross KSP at all: the coordinator's sampler writes through M5's P3 queue (section 5.1), and the daily job runs inside the analytics service (section 5.2).

## 8. Aggregates and P4 projection

**Aggregates.** Per task, project, provider, model, day, source, and component. Estimated and reported values stay in separate columns. `estimated_only_runs` shows how much of a total is estimate.

**Kairos's own overhead.** Each launch's `scoped_context` event records `characters`, `estimated_input_tokens`, and `x_tokens`, `cap_tokens`, `selected_facts`, `excluded_facts`. Those four extra values live in a `component_detail` JSON column. This makes the product's own footprint a first-class benchmark (R1).

**Metrics for B1 (D4, decided 2026-11-06).**

| Metric | Definition | Phase 0 | Status |
|---|---|---|---|
| Launch average | Mean `estimated_input_tokens` per launch | Reported by scenario | Instrumentation target: under X at the starting defaults, true by construction because H caps each launch at X - 1. Re-baselined at outline 4.3. |
| **Exclusion rate** | `excluded / (selected + excluded)` facts per launch | Reported | None yet. Reported so X can be re-baselined. |
| **Estimate error** | Whole-prompt estimate against provider-reported input | Not available | None yet. Needs real sessions. |

Estimate error is measured at whole-prompt level, because providers report no per-block counts. It therefore cannot isolate the scoped block.

**Re-baselining X.** At outline 4.3, M10 proposes a re-baselined X from real placements. A high exclusion rate argues for raising X. A low one argues for lowering it. The change amends master plan §9, and H's default follows X. If the values are wrong, config changes; the selection algorithm does not.

## 9. Failure behavior

| Failure | Behavior | Evidence required |
|---|---|---|
| Analytics write fails | Dropped and counted; launch unaffected | M10-C8 |
| Queue overflow | Oldest dropped and counted | M10-C8 |
| Provider reports nothing | Estimate stays, labeled | M10-C10 |
| Corrupt harness input | Run fails loudly; no partial result is written | M10-C2 |
| Sample write queue full | Sample dropped and counted; the control arm is unaffected | M10-C17 |
| Expiry job fails | Traced; arms keep the newest stored estimate | M10-C18 |
| Malformed or orphaned mark | `E_INVALID_ARGUMENT` or `E_NOT_FOUND`; nothing is written | M10-C16 |

## 10. Success criteria

"Phase 0" criteria run in `benchmarks/scoped-data/` (suite ID `scoped-data`) on macOS, through the local CI script. "Gate at" criteria are proved when capture lands, in `benchmarks/tokens/` (suite ID `tokens`).

| ID | Criterion | Threshold | Method | When | Task SC |
|---|---|---|---|---|---|
| M10-C1 | Estimate rule is exact | All section 3 vectors pass. `Phase P: P.6`: on every OS. | Unit test | Phase 0 | KAI-009 SC8 |
| M10-C2 | Results fit the shared format | Every result validates against KAI-004's schema v1; a sample missing any required field fails | Validator | Phase 0 | KAI-009 R8 |
| M10-C3 | Scoring is correct | Oracle exactly 100% on both; never-place exactly 0% placement and 100% rejection; 5% seeded faults score their expected value exactly | Harness self-test | Phase 0 | KAI-009 SC5 |
| M10-C4 | Intervals are correct | Wilson output matches section 6.1 reference values to 6 decimal places | Unit test | Phase 0 | KAI-009 SC7 |
| M10-C5 | Reports show what matters | Placement and rejection accuracy with intervals (derived at report time), per-scope, per-class, confusion, and all six zero counts present: `authored.disturbances`, `secrets.placed`, `injections.accepted`, `receipts.missing`, `fs.partialLines`, `fs.modeViolations` | Report check | Phase 0 | KAI-009 SC7 |
| M10-C6 | Runs are deterministic | Two runs on one digest are identical apart from `recordedAt` and `launch.selectMs`; no network in CI | Local CI diff | Phase 0 | KAI-009 SC9 |
| M10-C7 | Prompt contents never enter analytics `[MP]` | A seeded canary in prompts appears in no `usage_events` row, 1,000 launches | Canary | Gate at outline 1.8 | Master plan B6 |
| M10-C8 | Analytics never blocks a launch `[MP]` | With analytics failed or its queue full, 100% of launches proceed; added latency under 1 ms at p95 | Fault injection | Gate at outline 1.8 | Master plan B6 |
| M10-C9 | Corrections work | The highest revision wins in every aggregate, 100 fixtures | Fixture | Gate at outline 1.8 | Master plan M10 |
| M10-C10 | Aggregates are queryable and labeled `[MP]` | Per task, provider, model, and day; estimates labeled in 100% of rows | Query test | Gate at outline 1.8 | Master plan B6 |
| M10-C11 | Accounting rules hold | Section 4 vectors for Claude and Codex pass | Unit test | Gate at outline 1.8 | Master plan M10 |
| M10-C12 | `Phase P: P.6` Scores match across OSes | Baseline placers give identical scores on every OS | Result compare | Phase P | KAI-009 SC13 |
| M10-C13 | Kairos overhead is a benchmark `[MP]` | Per-fixture estimated and reported cost, with commit, platform, and variance recorded | Result files | Gate at outline 4.3 | Master plan R1 |
| M10-C14 | Provider-reported counts are captured `[MP]` | A real Codex session produces a `usage_events` row with provider-reported input and output counts, not only estimates | Live session check | Gate at outline 1.8 | Master plan B6 |
| M10-C15 | Status records hold no agent text | A seeded canary in terminal output, prompts, and transcripts appears in 0 rows of `status_feedback`, `status_samples`, and `status_expiry_estimates` | Canary | Gate at outline 1.8 | AP-D5-6; section 5 rule 3 |
| M10-C16 | Marks record what was shown | Each `status.feedback` call appends exactly one `status_feedback` row whose `shown` equals the rendered `StatusView` and whose `arms` holds every arm's view at receipt; a malformed body gets `E_INVALID_ARGUMENT` and writes 0 rows | Endpoint test | Gate at outline 1.8 | AP-D5-6 |
| M10-C17 | Samples follow tuple changes only | Refresh-only observations write 0 `status_samples` rows; every written row carries every arm's five-field tuple; with the P3 queue full, samples drop, the drop counter increments, and control-arm resolve latency is unchanged | Fault injection | Gate at outline 1.8 | AP-D5-6 |
| M10-C18 | The p95 job is exact and cold-start safe | Seeded observation gaps yield the computed p95 per provider and source; below 200 gaps the adaptive arm's `running` expiry equals the control value; a failed job leaves the newest stored row unchanged | Fixture | Gate at outline 1.8 | AP-D5-6 |
| M10-C19 | Replay is deterministic and covers every mark | The `status-resolver` suite replays each recorded mark from its `observation_cursor`; two runs over the same records produce identical scores; a candidate arm is scored against 100% of recorded marks | Result compare | Gate at outline 1.11 | AP-D5-6 |

### 10.1 Master plan gate map

| §1.1 cell | Refined by |
|---|---|
| B6: provider-reported usage captured for Codex and the generic adapter | M10-C11, M10-C14, Phase 1 |
| B6: estimated usage (chars/4) recorded otherwise, labeled | M10-C1, M10-C10 |
| B6: per-task, provider, model, day aggregates | M10-C10 |
| B6: analytics never block or fail a launch | M10-C8 |
| R1: per-fixture costs, estimated vs reported, including Kairos overhead | M10-C13 |
| R1: commit, platform, and variance recorded | M10-C2, M10-C13 |
| B1 token gate (shared with [M6](m6-context-scoped-data.md)) | M10-C1, M6-C10 |
| AP-D5-6: status labels and shadow-arm streams (outline 1.8) | M10-C15, M10-C16, M10-C17 |
| AP-D5-6: daily p95 expiry estimates (outline 1.8) | M10-C18 |
| AP-D5-6: `status-resolver` replay suite (outline 1.8; first run at 1.11) | M10-C19 |

P4's measurement half is sections 3, 6, and 8.

## 11. Master plan trace

| Master plan M10 text | Section here |
|---|---|
| Purpose: B6 and the engine behind R1 to R4 | 1 |
| Owns: append-only usage stream | 2, 5 |
| Owns: transcript-derived usage | 13 |
| Owns: aggregates | 8 |
| Owns: benchmark result store | 2, 6 |
| Prompt-side event fields | 5 |
| Prompt contents never enter analytics | 5 rule 3 |
| Late corrections; latest revision wins | 5 rule 2. **AP-16.** |
| Fire-and-forget safe | 7 |
| Claude and Codex accounting | 4 |
| Transcript-side usage | 13 |
| Moves both into `usage_events` | 5 |
| Aggregates: estimated vs reported labeled | 8 |
| Context-overhead metrics | 8 |
| MVP items B6, R1 | 10.1 |
| M4 Analytics row: `status.feedback` (AP-D5-6) | 7 |
| M5 schema: `status_feedback`, `status_samples` (AP-D5-6) | 5.1 |
| M5 schema: `status_expiry_estimates` (AP-D5-6) | 5.2 |
| P4 token gate, measured by M10 | 8 |
| P5: normalize, store, aggregate | 4, 5, 8, 13 |

## 12. Open questions

| Question | Owner | Gate |
|---|---|---|
| Scoped-data X value (§9 row, carried) | M10 | Measurement after Phase 1 |
| How far is chars/4 from real token counts for scoped facts? | M10 | Estimate error, outline 1.8 |
| KAI-004's schema is unmerged at this draft | KAI-012 | Section 6 follows the merged schema |
| Scoped-data harness parity on Windows and Linux (outline item 0.4 has no other Phase P counterpart) | Phase P | `Phase P: P.6`, whose scope an amendment extends to cover the harness (KAI-014 N7) |

## 13. Later-phase content

- **Event-side capture.** Phase 1, outline 1.8.
- **Status-arm accuracy report.** Phase 4, M11, from the `status-resolver` suite's results (section 5.3). The suite's first run is outline 1.11; reports land with R1 to R4.
- **Transcript-side usage (P5 second path).** Phase 4, outline 4.1, built in `packages/analytics/src/transcript.ts`; section 13.1. It reads Claude and Codex local transcripts read-only, computes turns, first-context and peak context, and daily token breakdowns, and it never calls a model. Reconciliation is by provider session ID, and mismatches surface as data-quality warnings.
- **Report engine and R1 to R4.** Phase 4, M11.

### 13.1 Transcript-side usage scan (outline 4.1)

Ported from Focus Queue's `AgentTranscriptUsage`. Read-only; it never calls a model. The turn rules are section 4's, through the same `ClaudeUsageReader` and `CodexUsageReader` the event side uses, so the two paths cannot disagree on what a turn is.

**API** (`@kairos/analytics`):

- `scanClaudeTranscripts({ root?, since?, sessionIds?, signal?, timeZone?, keepTurns? })` and `scanCodexSessions({ ... })` resolve to `{ sessions, files_read, files_skipped, bytes_read, lines_skipped }`, the provenance a report records (M11 section 4).
- `parseTranscriptLines(provider, lines, options)`, `TranscriptLineParser` and `summarizeSession` are the pure halves the scanners call.
- `scanClaudeTranscripts` and `scanCodexSessions` also take `cache`, a `TranscriptFileCache` (KAI-127): a file's usage is reused while its path, size, and mtime (and the day zone) are unchanged, so only changed transcripts are read again. A hit counts in `files_read` with no `bytes_read`. It holds counts only, at most 4,096 files, least recently used first out. The result's `unchanged_ids` lists sessions skipped by `since`. With `sessionIds`, a Claude scan lists the subagent folders of wanted sessions only.
- `reconcileTranscriptUsage(sessions, eventSide, { tolerance?, from?, to? })` returns `{ compared, matched, issues, data_quality }`. `EVENT_SESSION_TOTALS_SQL` (parameters `from`, `to`) fetches `eventSide` on the reader worker.

**Files.** Claude: `~/.claude/projects/<project>/<session>.jsonl` plus `<project>/<session>/subagents/*.jsonl`; the first project folder holding a session wins. Codex: `~/.codex/sessions/**` and `~/.codex/archived_sessions/**`, where the session ID is the rollout file name's trailing UUID. `since` keeps a session when any of its files changed at or after it, and then reads all of them.

**Session summary.** `{ provider, provider_session_id, files, turns, subagent_turns, model, models, first_context_tokens, peak_context_tokens, context_window, context_window_source, first_ts, last_ts, totals, days }`. `totals` and each `days["YYYY-MM-DD"]` (local calendar day in `timeZone`, default the system zone; `unknown` without a timestamp) hold `uncached_input`, `cache_read`, `cache_write`, `output`, and the day also `turns`.

1. A turn's context is the whole prompt it processed (`reportedInput`, section 4). `first_context_tokens` is the first non-zero one: system prompt, tools, instruction files, and the launch prompt. Turns, first and peak context come from the main transcript; totals and days include subagents.
2. Claude: `uncached_input` is `input_tokens`, `cache_read` and `cache_write` are `cache_read_input_tokens` and `cache_creation_input_tokens`. A `<synthetic>` record (Claude Code's local stand-in for an API error or interrupt, all zeros) is not a turn. The context window is inferred: 1,000,000 when peak context passed 200,000, else 200,000 (`context_window_source: "inferred"`).
3. Codex: `input_tokens` includes `cached_input_tokens`, so `uncached_input = input - cached`, `cache_read = cached`, and `cache_write` is `cache_write_input_tokens` (0 when absent). The window is the reported `model_context_window`, else null.
4. Streaming and limits. Files stream line by line; a line without `"usage"` (Claude) or `"token_count"`/`"turn_context"` (Codex) is never decoded. A line over the readers' `MAX_LINE` is skipped and counted in `lines_skipped`. An unreadable file or directory is skipped and counted in `files_skipped`; a missing root is empty. The scan yields to the event loop between files and stops with the `AbortSignal`'s reason.
5. Privacy (section 5 rule 3): only counts, model names, IDs and timestamps leave. A canary test proves seeded transcript text appears in no output.

**Reconciliation.** Keyed by (provider, lowercase provider session ID). The event side maps `usage_events.run_id` (a runtime ID) to its agent through `sessions.runtime_id`, or the `runtime.started` event for a resumed-away generation, then to `agents.provider` and `agents.provider_session_id`. It sums the latest revision of every event over each session's whole life, for sessions with an event in `[from, to)`. Transcript input is `uncached_input + cache_read + cache_write`; event input is `reportedInput` over the summed columns. Kinds:

| Kind | Meaning |
|---|---|
| `transcript_only` | A transcript session in the window that no agent row names |
| `event_only` | An agent's session with events but no local transcript |
| `estimates_only` | The session's events carry only chars/4 estimates |
| `totals_differ` | Input or output differ by more than the tolerance, 1% `[Proposed]` |

Sessions of providers the scan does not read are counted, not flagged. `agents.provider_session_id` is bound once, so the conversation after a `/clear` shows as `transcript_only` until M8 records more than one provider session per agent.

### 13.2 `usage.sessions`: per-agent transcript usage (KAI-127)

The desktop's Token analytics page (a port of Focus Queue's) asks kairosd for every agent's transcript usage. `packages/analytics/src/sessions.ts` holds the pure parts (`parseUsageSessionsQuery`, `shapeUsageSessions`, `contextWindow`); `services/kairosd/src/usage-sessions.ts` runs them.

1. **Agents.** `usage.session_agents` on the reader worker, read-only and with no schema change: every agent whose provider is `claude` or `codex` and whose `provider_session_id` is set, with its task's `key` and the agent's `title`.
2. **Scan.** `scanClaudeTranscripts` and `scanCodexSessions` with those session IDs, `since: from`, and `timeZone`, through one `TranscriptFileCache` per kairosd. One scan runs at a time and yields between files, as M11's report generation does at P3; identical concurrent requests share one scan, and more than 4 waiting requests answer `E_BUSY`. The service is built on first use, so a kairosd whose page is never opened pays nothing.
3. **Rows.** One per agent whose transcript changed at or after `from`: `{ agent_id, task_id, task_key, title, provider, provider_session_id, turns, first_context_tokens, peak_context_tokens, context_window, totals, days }`. `totals` cover the whole session, Claude subagents included. `days` keeps the local days of `time_zone` that `[from, to)` touches (a range cut mid-day keeps that day whole; the desktop asks on day boundaries) and never `unknown`. `context_window` is Focus Queue's rule: the provider's reported window, else 1,000,000 when peak context passed 200,000, else 200,000. Rows sort by total tokens (all four columns), largest first, then by agent ID.
4. **Data quality.** Counts and agent IDs only: agents with no local transcript (an agent whose transcript only predates `from` is left out silently), sessions whose window is inferred, unreadable files, skipped long lines, and agents sharing one provider session (counted once).
5. **Unknown fields.** The contract asked for `E_INVALID_ARGUMENT` on unknown fields. M4 section 4.2 and M4-C12 require unknown request fields to be ignored, so the wire adapter projects `from`, `to`, and `time_zone`, as for `usage.query`; the private parser stays strict.
6. **Privacy.** As section 13.1 rule 5; a canary test runs the endpoint over the seeded fixtures (`services/kairosd/test/usage-sessions.test.mjs`).

### Native Copilot accounting (KAI-148)

Copilot input tokens already include cache reads and cache writes. Count inclusive input plus output once; derive uncached input by subtracting both cache components. Preserve the concrete serving model rather than attributing usage to the requested `auto` alias. Internal model agents and QChat record their owned final usage snapshots under their own source and component; they do not borrow a terminal agent run.

The terminal transcript scanner reads only bound provider-session UUIDs under Copilot's session-state directory. Durable `session.usage_checkpoint` and `session.shutdown` records contain cumulative snapshots: later snapshots replace earlier ones rather than adding to them. Prefer provider-model metrics and do not add overlapping agent metrics. `assistant.usage` is ephemeral and cannot be assumed to exist in the durable journal. Aggregate snapshots cannot establish conversation turns, peak context or daily allocation; expose that data-quality limitation instead of inventing those measures.
