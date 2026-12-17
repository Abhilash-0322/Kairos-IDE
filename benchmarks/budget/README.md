# §5.2 budget suite (KAI-011, R2 KAI-117)

This suite measures the master plan §5.2 performance budgets. Each harness writes one `result.v1` file with raw samples. Published tables come only from committed results (SC6). `evaluate.mjs` evaluates them against `budgets.json` (section "R2 suite" below).

**Proxy rule.** A proxy result carries `labels.disposition` set to `proxy` or `proxy-lower-bound` everywhere it appears. A proxy never satisfies a gate (SC1) and never tightens a ceiling (SC8). A proxy already above its ceiling is a red flag (R2), because the full product can only cost more.

## Row dispositions (SC1)

This table started from the KAI-011 task plan R1; outline 4.4 (KAI-117) mapped every row to the harness and measurement that now feed the R2 evaluator. The machine form of each row is `budgets.json`.

| §5.2 row | Checks in `budgets.json` | Suite and measurement | Status 2026-12-02 (committed results) |
|---|---|---|---|
| Idle CPU, 1/10/30 shells, four panes | `idle-cpu-1`, `-10`, `-30`: mean % of one core, `< 3` | `budget-idle-cpu`, `cpu-percent-one-core`, `component=kairos` | Unmeasured: no committed run. Proxy lower bound (Rust host + keepers only) until a rig adds kairosd, a client, and a window |
| Focused input during output load | `focused-input-1`, `-10`, `-30`: p95 ms, `< 50` | `latency`, `input_to_echo` | Unmeasured; R4 harness `benchmarks/latency/run.mjs` labels it proxy (KSP client, no renderer, no 60 Hz paint) |
| Attention and status | `attention-status-1`, `-10`, `-30`: p95 ms, `< 300` | `latency`, `event_to_display` | Unmeasured; proxy (event frame on a second client, not client display) |
| 30 sessions, four visible, memory | `memory-30`: max MiB, `< 1024` | `pty-conformance` G4 `rust/darwin`, `host-footprint-rss` | Proxy lower bound: 140 MiB, host + keepers under a 30-session flood. No kairosd, model, webview, renderer, or GPU. Hidden-pane cost (SC14) not measured |
| Reconnect after UI kill | `reconnect-1`, `-10`, `-30`: p95 ms, `< 1000` | `latency`, `reconnect_to_usable` | Unmeasured; proxy. The gate names no percentile: p95 is proposed. State fidelity is not in this number |
| Output flood | `output-flood-g4`, `-g6`, `-g8`, `-g11`, `-g13`: every run passes | `pty-conformance` G4, G6, G8, G11, G13 `rust/darwin`, `labels.result` | G4, G8, G11, G13 met. G6 (cancellation) unmeasured: no committed run |
| Persistence | `persistence-commit`: median ms, tracked for regression only | `budget-wal-commit`, `commit-latency`, `cell=full-fullfsync` | Unmeasured: no committed run. Proxy: commit cost only; the no-loss gate is fault injection (outlines 1.2, 2.5) |
| Packaging | `packaging-installer`: DMG MiB, `< 300`; `packaging-cold-start`: worst run ms, `< 3000` | `budget-packaging` (from `packaging.mjs`), `installer-size`, `cold-start` | Unmeasured: needs a packaged app and a reboot; manual, not in the night parts |
| Scoped data (B1) | `scoped-data-tokens`: mean estimated tokens, `< 800`; `scoped-data-accuracy`: % correct, `>= 97` | `scoped-data` `placement-v1` test split, `launch.tokens`, `placement.correct` | Tokens met (299, chars/4 estimate). Accuracy tuning (83.7%) |

## Suites

| Suite | Command | Result directory | Runs |
|---|---|---|---|
| `budget-wal-commit` | `node benchmarks/budget/wal-commit.mjs` | `benchmarks/results/budget-wal-commit/` | 3 cells × 5 randomized runs, 50 warm-up and 500 timed commits each; about 15 s |
| `budget-idle-cpu` | `KAIROS_PTY_HOST=rust [KAIROS_PTY_BIN=<host>] node benchmarks/budget/idle-cpu.mjs --sessions <n>` | `benchmarks/results/budget-idle-cpu/` | 5 runs × (30 s warm-up + 5 × 60 s intervals); about 27 min |

### Common rules

- Run on Mac16,8 inside the quiet window, wrapped in `python3 benchmarks/preflight/mac_quiet_preflight.py --report <out.json> -- <command>`. KAI-012's night script adds this wrapper to `night.json` entries itself.
- A busy-machine run is a dry run, never evidence (R3).
- `--record-preflight` (KAI-117, 2026-12-02) runs the preflight before and after a part without letting it refuse, and stamps each result the part writes with `labels.quietState` (`quiet` only when both checks passed, else `busy`), `labels.quietFailed` (failed check IDs, never observed values) and `labels.preflightSha256`. A full preflight run stamps `quiet`; `--no-preflight` stamps `unchecked`. The evaluator carries `quietState` onto every measurement, and M11 reports show busy rows as night measurements, not quiet-window evidence.
- Results never overwrite. A second run on the same day and commit gets an `-hhmmss` suffix.
- Run any build or repeat-stress job through `pnpm run heavy`.

### What `wal-commit` measures

Each commit is one P3-shaped transaction: a task update, an event insert, and a receipt insert. It runs in three cells:

1. `full-fullfsync`: the M5 macOS setting.
2. `full-nofullfsync`: SQLite's macOS default.
3. `normal`: a comparator only.

Every run uses a fresh database. Each run asserts the effective pragmas, `integrity_check`, and `foreign_key_check`.

### What `idle-cpu` measures

The suite starts the host with `--model none` and spawns N `/bin/zsh -f -i` sessions at 200×50. The first session is `focused`. Each run waits for every prompt, then warms up for 30 s. It then records `ps` cumulative CPU every 60 s for the host, the keepers (`--kairos-session-keeper`), and the shells. Kairos CPU is host plus keepers. Shells appear separately as `excludedFromKairos`.

A run is void, and the suite exits 1, in two cases:

- the keeper count differs from N;
- a keeper or shell exits during the window.

## R2 suite (outline 4.4, KAI-117)

The R2 suite runs the §5.2 table on Mac16,8 and fails only on regression. It follows [M11](../../docs/modules/m11-reports.md) sections 7.2 and 7.4.

| File | Role |
|---|---|
| `budgets.json` | Every §5.2 row verbatim, plus one or more checks per row: the budget (comparator, value, unit), the statistic, and the suite, measurement, and labels that supply it. `benchmarks/test/budget/budgets.test.mjs` fails when the text drifts from the master plan. |
| `plan.json` | The night plan: each harness invocation with its part, argv, env, expected minutes, timeout, and result directory. |
| `suite.mjs` | `--plan` prints the plan; `--run --part <n>` runs one part inside the quiet preflight, then the evaluator. |
| `evaluate.mjs` | Evaluates the newest result of every check and writes the `budget-suite` result. |
| `packaging.mjs` | Converts `size-breakdown.mjs` and `cold-start.mjs` output into `budget-packaging` results. |

### Dispositions

| Disposition | Meaning | Fails the suite |
|---|---|---|
| `met` | Within budget, from a stable, non-proxy result | No |
| `band` | Over budget, within 2× (the maintainer 2026-11-18) | No |
| `tuning` | Over 2× budget, or a correctness gate that has never passed: a tuning item | No |
| `regression` | Worse than the previous comparable result by more than `max(10%, 2 × larger CV)`; or a correctness gate that passed and now fails | Yes |
| `unmeasured` | No result on the reference hardware, or only unstable ones | No |
| `proxy` | Only a proxy result exists. `budgetStatus` says where it sits; a proxy over budget is a red flag | No |
| `invalid` | A matching result fails schema validation | Yes |

**Statistics.** Every value is recomputed from raw samples. Percentiles are nearest-rank, `sorted[ceil(q × n) − 1]`. Accuracy (`≥ 97%`) is read as an error budget: 3% allowed, band to 6%.

**Comparable results.** A result counts only on the reference hardware (`--hardware`, default `Mac16,8`). Regression compares the newest stable result with the previous stable one of the same kind: a proxy is never compared with a full measurement, and scoped-data results compare only on the same corpus digest. Correctness gates group the runs of one commit.

**Unstable results.** CV is recomputed from raw samples per run (`labels.run`) or per batch (`labels.batches`). Without either, the harness's `variance.value` is used. A CV over 0.10 (SC4) makes the result unstable. An unstable result is skipped as evidence. It can neither regress a row nor clear one, and the evaluator names it as `newestUnstable`.

### Night parts

Each part fits one heavy invocation of 60 minutes or less, preflight included. Run the parts one at a time, in the quiet window, on Mac16,8, from the repository root:

```sh
pnpm run heavy --label "KAI-117 R2 part 1" -- "$PWD/node_modules/.bin/node" benchmarks/budget/suite.mjs --run --part 1
```

| Part | Entries | Expected |
|---|---|---|
| 1 | `wal-commit`, `scoped-data`, `idle-cpu-1`, G8, G11, G13 | about 36 min |
| 2 | `idle-cpu-10`, `latency` at 1, 10, 30 sessions | about 49 min (latency durations are estimates until its first night) |
| 3 | `idle-cpu-30`, G6 | about 55 min (G6 is an estimate: no committed run yet) |
| 4 | G4 (3 runs of 10 min) | about 34 min |

`node benchmarks/budget/suite.mjs --plan` prints the exact commands. `--run --part <n> --dry-run` prints them, lists missing prerequisites, and runs the read-only evaluator. `--only <row|entry>` narrows a run.

**Before the quiet window:** `pnpm install --frozen-lockfile && pnpm run build`, and `cargo build --release --locked -p kairos-pty` through `pnpm run heavy`. The pty-conformance gates use `target/release/kairos-pty`; idle CPU and latency also honor `KAIROS_PTY_BIN`.

**What a part writes.** Harness results go to their own `benchmarks/results/<suite>/`. The preflight report, the run log, and the evaluation go to `.ci-local/budget-suite/`, never `benchmarks/results/`. The part exits with the evaluator's code (1 on regression or an invalid result). It exits 1 when a harness crashed, timed out, or wrote no result, and with the preflight's 1, 2, or 3 when the machine was not quiet.

**After the night.** Commit the new harness results, then write the committed evaluation:

```sh
node benchmarks/budget/evaluate.mjs --committed-only --commit-result
```

It writes `benchmarks/results/budget-suite/<yyyy-mm-dd>-<lane>-<short-sha>.json`, with one measurement per measured check. Each measurement carries its samples and labels: row, check, budget, disposition, source and its SHA-256, and unit.

### Packaging (manual)

Packaging needs a packaged app from the commit under test, so it is not in any night part. Run the adapter from the same commit:

1. Installer size: `node conformance/packaging/size-breakdown.mjs --app <Kairos.app> --dmg <dmg> --updater <app.tar.gz> --out <size.json>`, then `node benchmarks/budget/packaging.mjs --size <size.json>`.
2. Cold start: follow `conformance/packaging/TIMING_GATES.md` (probe build, reboot, quiet preflight) with `--out <cold.json>`, then `node benchmarks/budget/packaging.mjs --cold-start <cold.json>`.

## Variance (SC4)

`variance.value` is the largest coefficient of variation of per-run medians or means across cells. A value over 0.10 flags the result as unstable, and an unstable result cannot support a gate.
