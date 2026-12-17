# Packaging timing gates (KAI-008, re-run on Tauri by KAI-081)

**Status: committed, not run.** A busy-machine timing is never evidence (KAI-012 launch brief). These commands run in the 1:00-8:00 AM EDT quiet window on Mac16,8, with every agent stopped and the [quiet-state protocol](../../benchmarks/preflight/QUIET_STATE_PROTOCOL.md) followed.

## SC6 and M13-C12: cold start under 3 s

**Criterion.** Process launch to first painted window under 3,000 ms, for the first launch after a reboot and for the worst of 10 later runs, on Mac16,8 `[MP]`.

**Before the command.**

1. Build the app from the commit under test, with the probe feature: `CARGO_TARGET_DIR=$HOME/Library/Caches/kairos/cargo-target-tauri pnpm run heavy --label "package mac probe" -- node apps/desktop/scripts/package-mac.mjs --version 0.0.1 --features probe`. Release builds carry no probe; the probe build differs only by the `probe` cargo feature (`src-tauri/src/package_probe.rs`), which acts only when `KAIROS_PROBE_REPORT` is set.
2. Reboot. Log in, enter the quiet state, and do not launch Kairos.

**The command** (repository root, Terminal.app):

```sh
python3 benchmarks/preflight/mac_quiet_preflight.py --report evidence-cold-start-preflight.json -- \
  node conformance/packaging/cold-start.mjs --app apps/desktop/release/0.0.1/Kairos.app \
  --out evidence-cold-start.json --later-runs 10
```

**Reading the result.** Exit 0 means quiet before and after, and both numbers are under budget. Exit 1 from the preflight means the state was wrong and nothing ran. Exit 3 means discard the run. Exit 1 after a clean preflight means the budget failed: `firstMs` or `worstLaterMs` in `evidence-cold-start.json` is 3,000 or more. Each run records both the in-process time (the Rust core's start in `run()` to the renderer's `window_ready` call) and the external spawn time, and the gate uses the larger. A run with no `window_ready` mark fails. Timing runs set `KAIROS_PROBE_NO_DAEMON=1`, so the app stages nothing and installs no unit.

**Limits.** The build is ad hoc signed. A notarized build adds a first-launch Gatekeeper assessment, which may cost time, so repeat this gate on the first Developer ID build. First paint is `window_ready`, which `index.html` calls once React has committed content into `#root`; the Rust core shows the hidden window on that call (M13 section 9.3). Not verified: whether it matches the frame the user sees within one display refresh (qualified in outline 0.7). Before the Tauri port, first paint was the window's `ready-to-show` event; the report keeps that event's field names.
