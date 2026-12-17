# R4 latency harness (KAI-117)

`run.mjs` measures the master plan R4 latency report: p50, p95, and p99 per workload size (1, 10, or 30 sessions). [M11](../../docs/modules/m11-reports.md) section 7.3 specifies it.

It times every span at a KSP client with `performance.now()`, below the renderer and 60 Hz paint. Every result therefore carries `labels.disposition: "proxy"` and never satisfies a §5.2 gate (budget README, proxy rule).

## Run

```sh
KAIROS_PTY_BIN=<release kairos-pty> node_modules/.bin/node benchmarks/latency/run.mjs --sessions 30 --commit-result
```

| Flag | Default | Meaning |
|---|---|---|
| `--sessions N` | required | Session count: the focused `zsh -f -i` plus N-1 load sessions |
| `--samples N` | 1,000 echo, 300 event, 200 reconnect, 300 snapshot | Timed samples for every metric |
| `--warmup N` | 20 | Discarded samples per metric before timing |
| `--batches N` | 10 | Batches for the variance; each batch runs the four metrics in shuffled order |
| `--out <file>` or `--commit-result` | a file under the OS temp folder | `--commit-result` writes `benchmarks/results/latency/<yyyy-mm-dd>-<lane>-<short-sha>-s<N>.json`, adding `-hhmmss` if that file exists |
| `--lane` | `KAIROS_LANE` or `local` | Lane label |
| `--load-lines-per-sec` | 50 | Load rate per load session |
| `--event-gap-ms` | 1,000 | Random idle time before each event sample, so samples cannot phase-lock to a periodic delivery |

Before it starts, the harness needs three things:

- A host binary in `KAIROS_PTY_BIN`, or else `target/release/kairos-pty`. The harness copies the binary into its temp folder and runs the copy.
- A built `services/kairosd/dist`.
- A built `packages/terminal-state/dist`, which the host's model process loads.

Run measurements only at night, through `pnpm run heavy`. A daytime run is a smoke run and is never evidence.

## Setup

1. The harness makes a fresh `/tmp/kr4lat-*` root, which holds the support folder, `HOME`, and both sockets. It never touches the real Kairos support folder or Focus Queue.
2. It starts the host copy with `--model process`, so `services/kairos-term` serves snapshots, and waits for `model_ready`.
3. It starts `kairosd --support <root>/s`. kairosd adopts that host, as in `services/kairosd/test/model-reattach.test.mjs`.
4. It creates the sessions at 200×50 with the Phase 0 argv form of `session.create`:
   - The focused session is `zsh -f -i`. It prints the KAI-019 `colored-log` workload once (2,050 lines), so snapshots carry a full scrollback.
   - Each load session is a `zsh -f` loop. It prints one ~190-column SGR line every 20 ms (`zselect`, no fork per line).
5. It opens client W, the window. W attaches four visible panes, acknowledges every output frame, holds the focused lease, and subscribes to `task.updated` events.
6. It opens client A, a CLI connection. A sends the mutations and watches `session.state`.

When the run ends or fails, every process and the root are removed. A session that leaves `running`, or a host or kairosd exit, voids the run: it exits 1 and writes nothing.

## Metrics

| Measurement | Start | Stop |
|---|---|---|
| `input_to_echo` | W writes a `terminal.input` frame with a unique marker | The output frame after which the focused session's output, with ANSI codes removed, contains the marker |
| `event_to_display` | A receives the `task.update` response with its fresh receipt: the commit point as a client sees it | W receives the `event` frame whose title carries the correlation ID |
| `reconnect_to_usable` | W's socket is destroyed | A new connection has finished `hello` and `session.attach` (snapshot mode), installed every chunk through `ClientBinding` into a fresh headless terminal, and had `lease.acquire` answered |
| `snapshot_install` | W sends `terminal.snapshot` | Every chunk has arrived and `ClientBinding.install` has resolved, with its sha256 checked |

## Result

The result is one `result.v1` file with suite `latency`:

- One measurement per metric, in ms, holding every timed sample in the order taken.
- `labels.method` and `labels.sessions` on each measurement.
- `variance`: the largest CV of per-batch medians.
- `labels.taskPolicy`, which records a run under `taskpolicy -b` (`pnpm run heavy`).

The summary prints nearest-rank percentiles, `sorted[ceil(q·n) − 1]`.
