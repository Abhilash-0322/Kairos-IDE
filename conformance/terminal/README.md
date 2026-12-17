# Terminal fidelity suite (`terminal-fidelity`, KAI-007)

**What:** proves that `TerminalStateAdapter` (`packages/terminal-state`) restores a terminal session so a client cannot tell it detached.
**Why:** faithful reattach is Kairos's core promise (M3, P2). The engine and serializer are experimental upstream, so the corpus makes every version bump a one-command rerun.
**How:** a pinned byte-stream corpus is snapshotted at every chunk boundary and at forced hard cuts, restored into fresh terminals (headless and real `@xterm/xterm`), and compared cell by cell. Then the tail is applied and compared again.

## Parts

| Path | Role |
|---|---|
| `corpus/` | Fixtures with exact chunk boundaries and timing; `index.json` pins file and stream digests |
| `comparator.mjs` | Captures a terminal's perceivable and program-observable state and names each difference by path |
| `sweep.mjs` | Cut-point sweep: boundaries, forced CSI/OSC/DCS/string/ESC/UTF-8/sync/alt-edge cuts, continuation |
| `cases.mjs` | Shared mutation (SC2) and disable-and-fail (M3-C6, C7, C17, C18, C21) cases |
| `xterm-jobs.mjs`, `tauri/` | The same checks in real `@xterm/xterm` 6.0.0 inside WKWebView, the Tauri shell's macOS engine (KAI-082) |
| `attach-driver.mjs` | A test model of kairosd's attach stages over a bounded ring (SC9) |
| `memory-adapter.mjs` | A second adapter with no engine, for the R1 contract suite |
| `saturation.mjs` | SC11 flood through a simulated host ring with M2 watermarks |
| `flood-e2e.mjs` | Outline 2.6 Output flood gate through the real host, `kairos-term`, and `kairosd`: fast, slow, and disconnecting readers; zero silent loss; M3-C10 and G4 memory (KAI-062) |
| `bench/` | SC12 timing and memory commands (quiet window only) |
| `tools/` | Recorder, synthetic generator, digest pinning, fixture viewer |

## Run order

1. `pnpm run build`, then `pnpm run test`. It runs `conformance/test/terminal/` (comparator mutations first), plus the contract, attach, failure, declared-set, corpus, and differential suites.
2. Real client, one heavy job at a time:
   `pnpm run heavy -- --label "xterm <job>" -- node conformance/terminal/tauri/run.mjs <job> [--out file.json]`. Harness details: `tauri/README.md`.
   Jobs: `mutation`, `tracked`, `mouse`, `sync`, `replies`, `parity`. Set `KAI007_SERIALIZER=extended` to use the amendment A1 serializer.
3. Broad headless sweep, after `parity` passes:
   `pnpm run heavy -- --label "KAI-007 sweep" -- node conformance/terminal/sweep.mjs --serializer extended --out sweep.json`.
4. Saturation: `pnpm run heavy -- --label "KAI-007 saturation" -- node conformance/terminal/saturation.mjs --mib 32 --out saturation.json`.
5. End-to-end flood (KAI-062): `pnpm run heavy -- --label "KAI-062 flood-e2e" -- node conformance/terminal/flood-e2e.mjs --out <dir> --sessions 1,30`. Its negative check, which must report `negative_check.detected`: add `--inject-drop frame` (or `bytes`). The stream check's fixture half runs in `pnpm run test` (`test/terminal/flood-e2e-verifier.test.mjs`).

A failure prints the fixture, the cut, the label (`forced:csi@5073`), each mismatched path with expected and actual values, and a reproduce command.

## Timing gates (quiet window only)

A busy-machine timing is never evidence. These run from Terminal.app in the 1:00 to 8:00 AM EDT quiet window, with agents stopped (`benchmarks/preflight/QUIET_STATE_PROTOCOL.md`):

```sh
# SC12 / M3-C13: serialize plus install p95 over n = 300 at 200 x 2,000, in real xterm.
python3 benchmarks/preflight/mac_quiet_preflight.py --report conformance/terminal/results/sc12-install-preflight.json -- env KAI007_SERIALIZER=extended node conformance/terminal/tauri/run.mjs bench --out conformance/terminal/results/sc12-install.json

# SC12 / M3-C10: snapshot bytes and model memory at 1, 10, and 30 sessions.
python3 benchmarks/preflight/mac_quiet_preflight.py --report conformance/terminal/results/sc12-memory-preflight.json -- node --expose-gc conformance/terminal/bench/model-memory.mjs --out conformance/terminal/results/sc12-memory.json
```

## Recording fixtures

`node conformance/terminal/tools/record.mjs <vim|less|htop|codex|claude>` records through node-pty in `/tmp/kai007-rec-<name>`, with the adapter answering device queries. It scrubs in place with same-length filler, then refuses to write if a scrub term survives. Codex and Claude Code run once, on the operator's credentials, with hooks, plugins, and MCP servers off. Review the recording with `tools/show-fixture.mjs`, then run `tools/pin-corpus.mjs`. ConPTY-captured Windows fixtures are Phase P (outline P.3).

## Upstream bump

Change the pins, then rerun steps 1 to 3. `selfTest()` fails closed on a renamed private field. The differential test shows whether the serializer port still matches upstream bytes. The decoder port in `ground-tracker.ts` mirrors `Utf8ToUtf32` at 6.0.0, so re-diff it against the new source.

## Known limitations and warnings (keep in mind)

Recorded 2026-11-12 from an independent sanity pass. These do not block the fidelity evidence above; they bound what it proves.

- **The pinned upstream serializer does not meet the guarantee on its own.** `addon-serialize` 0.14.0 drops underline style/colour and has the F3-F5 bugs (138 of 781 quick-sweep cuts failed). Amendment A1 was approved on 2026-11-12: the adapter-owned port (plus the F6/F7 fixes) is the default content serializer, and the upstream path remains selectable only for the differential test and comparison runs. Never ship the upstream path as the default.
- **Chunk-boundary divergence is untested by design.** xterm 6.0.0's `Utf8ToUtf32` loses a character when bytes split after a `0x80` continuation byte (finding F2; ZWJ is the common case). The sweep feeds references the model's own chunk boundaries, so it cannot detect model-vs-client divergence when production chunking differs between the PTY host's writes and the client's reads. Rare, upstream's bug, no production mitigation today; an upstream issue is recommended.
- **Private-field probing is brittle.** `engine-probe.ts` reads xterm internals (`_core`, `coreService.decPrivateModes`). `selfTest()` fails closed, but every xterm bump requires the full rerun above before the adapter can be trusted. Both pinned packages are experimental upstream.
- **Snapshot cost is unmeasured.** SC12 (restore p95 against the 500 ms reconnect half-budget; bytes and memory at 1/10/30 sessions) has never run; commands above await the quiet window. A busy-machine smoke showed one truecolor-heavy session at a 6.5 MB snapshot against the 8 MiB cap, where viewport overflow is a non-retryable `unfaithful`. Whether real 30-session workloads stay under the cap is unknown.
- **macOS-only evidence.** ConPTY rewrites the byte stream, so Windows fixtures must be recaptured (Phase P, outline P.3) and mouse, resize, and cancellation re-validated there.
- **Generated fixture excluded from the sweep.** `truecolor-grid-200x2000.json` (12.8 MB) is skipped by `sweep.mjs` (kind `generated`); its size-cap and `over_cap` behavior is covered by `conformance/test/terminal/failure.test.mjs` instead.
- **Operational notes.** Heavy-lock starvation has already caused multi-hour stalls; run one heavy job at a time with a logged, bounded wait. A stray `node_modules` install in the canonical checkout (incident 2026-11-10) awaits removal.

## Evidence hygiene (independent verification, 2026-11-12)

A second-pass verifier re-checked every claim against the artifacts (all VERIFIED; SC12 remains the only unmeasured criterion). It flagged these to keep in mind:

- **Evidence JSONs are not self-attributing.** Sweep, parity, and saturation outputs record no commit SHA (only ci:local results do). Provenance was cross-checked by hand against HEAD and timestamps; future runs should embed the commit.
- **`saturation.json` flag semantics.** `max_unapplied_bytes` (1,574,016) exceeded `ring_high` (1,572,864) by 1,152 B while `never_exceeded_ring` stayed true: the flag checks the 2 MiB ring capacity, not the high watermark. Watermark overshoot by in-flight bytes is real but bounded; the naming invites misreading.
- **Real-xterm query coverage is thin.** SC8's exactly-once guarantee rests on 3 query-bearing cuts in `xterm-replies.json` (headless coverage is broad). More real-client query cuts would strengthen it.
- **Declared-set trace is substring-based.** `declared-set.test.mjs` checks test titles against concatenated sources, not the runner's results; a matching comment would satisfy it. Low risk (titles are distinctive), not zero.
- **The generated fixture never restores into real xterm.** Its only coverage is the headless cap test; acceptable for a size-cap fixture, but it is the one fixture with no real-client restore.
