# PTY timing runs (quiet window only)

**What:** the exact commands for KAI-006's timing gates and comparison metrics.
**Why:** a busy-machine timing is never evidence (GATES.md section 5). These run only on Mac16,8 in its quiet state.
**How:** in the 1:00 to 8:00 AM EDT quiet window, with every agent stopped, follow `benchmarks/preflight/QUIET_STATE_PROTOCOL.md`, then run each command below from Terminal.app at the repository root. The preflight refuses to start unless the machine is quiet, and re-checks afterward.

Build once before entering the quiet state, so no build runs inside a measurement:

```sh
pnpm install --frozen-lockfile && pnpm run build
cargo build --release --locked -p kairos-pty   # only once the Rust host exists
```

## Commands

Each command runs 3 independent runs (R9: 5 repetitions inside one run) and writes KAI-004 v1 results under `benchmarks/results/pty-conformance/`. Keep each preflight report next to its results.

| Gate | Cell | Command |
|---|---|---|
| G5 echo p95 (SC8, M2-C5) | `node/macos` | `python3 benchmarks/preflight/mac_quiet_preflight.py --report benchmarks/results/pty-conformance/preflight-G5-node.json -- env KAIROS_PTY_HOST=node KAIROS_RECORD=1 pnpm exec node conformance/pty/stress/cli.mjs G5 --runs 3` |
| G6 cancellation p99 (SC9, M2-C6) | `node/macos` | `python3 benchmarks/preflight/mac_quiet_preflight.py --report benchmarks/results/pty-conformance/preflight-G6-node.json -- env KAIROS_PTY_HOST=node KAIROS_RECORD=1 pnpm exec node conformance/pty/stress/cli.mjs G6 --runs 3` |
| R9 comparison metrics | `node/macos` | `python3 benchmarks/preflight/mac_quiet_preflight.py --report benchmarks/results/pty-conformance/preflight-R9-node.json -- env KAIROS_PTY_HOST=node KAIROS_RECORD=1 pnpm exec node conformance/pty/stress/cli.mjs R9` |
| G5, G6, R9 | `rust/macos` | The same three commands with `rust` in place of `node`, once the portable-pty host exists |

## Rules

- A run counts only when the preflight exits 0. Exit 1 or 2 means it never started; exit 3 means discard the result.
- Never edit a recorded result. A correction is a new run.
- Thresholds live in GATES.md and do not change here.
