# Rust cell timing runs (quiet window only)

**What:** the exact commands for the `rust/macos` cell's timing gates G5 and G6 and the R9 comparison metrics (KAI-019 SC4).
**Why:** a busy-machine timing is never evidence (`conformance/pty/GATES.md` section 5). These are KAI-006's `conformance/pty/TIMING.md` commands with `rust` in place of `node`, nothing else changed.
**How:** in the 1:00 to 8:00 AM EDT quiet window, with every agent stopped, follow `benchmarks/preflight/QUIET_STATE_PROTOCOL.md`, then run each command from Terminal.app at the repository root. The preflight refuses to start unless the machine is quiet, and re-checks afterward.

Build once before entering the quiet state, so no build runs inside a measurement:

```sh
pnpm install --frozen-lockfile && pnpm run build
cargo build --release --locked -p kairos-pty
```

## Commands

Each writes KAI-004 v1 results under `benchmarks/results/pty-conformance/`; keep each preflight report next to its results.

| Gate | Cell | Command |
|---|---|---|
| G5 echo p95 (SC8, M2-C5) | `rust/macos` | `python3 benchmarks/preflight/mac_quiet_preflight.py --report benchmarks/results/pty-conformance/preflight-G5-rust.json -- env KAIROS_PTY_HOST=rust KAIROS_RECORD=1 pnpm exec node conformance/pty/stress/cli.mjs G5 --runs 3` |
| G6 cancellation p99 (SC9, M2-C6) | `rust/macos` | `python3 benchmarks/preflight/mac_quiet_preflight.py --report benchmarks/results/pty-conformance/preflight-G6-rust.json -- env KAIROS_PTY_HOST=rust KAIROS_RECORD=1 pnpm exec node conformance/pty/stress/cli.mjs G6 --runs 3` |
| R9 comparison metrics | `rust/macos` | `python3 benchmarks/preflight/mac_quiet_preflight.py --report benchmarks/results/pty-conformance/preflight-R9-rust.json -- env KAIROS_PTY_HOST=rust KAIROS_RECORD=1 pnpm exec node conformance/pty/stress/cli.mjs R9` |

## Rules

- A run counts only when the preflight exits 0. Exit 1 or 2 means it never started; exit 3 means discard the result.
- Never edit a recorded result. A correction is a new run.
- Thresholds live in `conformance/pty/GATES.md` and do not change here.
- Record the suite commit and the host commit with each result.
