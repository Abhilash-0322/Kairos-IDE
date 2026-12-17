# Scoped-data timing gates

Timing criteria run only in the quiet window, 1:00 to 8:00 AM EDT, with agents stopped, on Mac16,8 (KAI-009 launch brief). A busy-machine timing is never evidence: the `launch.selectMs` values in an ordinary harness result are not evidence either.

| Criterion | Measures | Budget (provisional, limits policy) |
|---|---|---|
| M6-C16 | Launch selection p95 on saturated scopes | under 10 ms |
| M6-C17 | `validate`, `budget`, `write` stage p95 | under 5 ms, 1 ms, 50 ms |

## The committed command

From a clean checkout of the commit under test, after `pnpm install --frozen-lockfile && pnpm run build`:

```sh
mkdir -p benchmarks/results/scoped-data-timing
python3 benchmarks/preflight/mac_quiet_preflight.py \
  --report benchmarks/results/scoped-data-timing/preflight.json -- \
  node benchmarks/tokens/timing.mjs --repeats 20 \
  --out benchmarks/results/scoped-data-timing/result.json
```

Exit 0 means the machine was quiet and every p95 is under budget. Exit 1 or 2 means the preflight refused, and nothing ran. Exit 3 means discard the result. Rename `result.json` to `<yyyy-mm-dd>-local-<short-sha>.json` before committing it (benchmarks/README.md).

**Status:** not run. KAI-012 schedules it in the quiet window.
