# WKWebView terminal harness (KAI-082)

**What:** a test-only Tauri 2 app that runs real `@xterm/xterm` 6.0.0 checks inside WKWebView, the macOS engine of the Tauri desktop shell. It is the successor of `../electron/` (Electron 45's Chromium).
**Why:** Tauri replaced Electron (the maintainer, 2026-11-23, KAI-073), so the KAI-007 fidelity evidence must be re-proved on the engine Kairos now ships (KAI-073 inventory risks 1 to 3, work package WP10).
**How:** Vite bundles `web/` plus the unchanged job modules (`../xterm-jobs.mjs` and what it imports) into `dist-web/`; Node built-ins resolve to small browser shims in `web/shims/`. The Rust binary embeds that bundle, opens one webview, and prints the page's JSON lines on stdout.

## Parts

| Path | Role |
|---|---|
| `src/main.rs` | Opens the `harness` webview; commands `harness_line` (print) and `harness_done` (exit code); a watchdog exits 3 |
| `Cargo.toml`, `Cargo.lock` | Own Cargo workspace; only pre-approved crates at the desktop crate's exact pins |
| `check-pins.mjs` | Fails if any locked package is not in `apps/desktop/src-tauri/Cargo.lock` at the same version and checksum |
| `web/index.html` | Loads the product CSP from `apps/desktop/src-tauri/tauri.conf.json` as a meta tag (default page) |
| `web/open.html` | Same page with no CSP, to tell an engine difference from a CSP block |
| `web/main.mjs` | Reports the engine (user agent, WebGL renderer, CSP violations), then runs one mode |
| `web/shims/` | `Buffer`, `node:crypto` (sync SHA-256), `node:fs` (bundled corpus, read only), `node:path`, `node:url`, `node:module` |
| `web/webgl.mjs` | WebGL on visible panes, forced context loss, DOM fallback, 30-pane stress |
| `web/drill.mjs`, `IME_CLIPBOARD_DRILL.md` | The human IME and clipboard drill |
| `run.mjs` | Builds the bundle and binary, runs one check, writes `--out` with the commit SHA |
| `compare.mjs` | Diffs a WKWebView report against the Electron report of the same job |

The shims' behavior against Node is tested in `conformance/test/terminal/tauri-harness.test.mjs`.

## Run

Set `CARGO_TARGET_DIR=$HOME/Library/Caches/kairos/cargo-target-tauri` (run.mjs defaults to it), so this crate shares compiled Tauri dependencies with the desktop crate. After each build, `run.mjs` copies the binary to `.bin/` (gitignored) and runs that copy, never the shared target's file. Every run compiles, so each goes through `pnpm run heavy`, one at a time:

```sh
pnpm run build   # the job modules import @kairos/terminal-state from dist/
pnpm run heavy -- --label "KAI-082 wk mouse" -- node conformance/terminal/tauri/run.mjs mouse --out conformance/terminal/tauri/results/wk-mouse.json
pnpm run heavy -- --label "KAI-082 wk webgl" -- node conformance/terminal/tauri/run.mjs webgl --out conformance/terminal/tauri/results/wk-webgl.json
```

`--freeze` freezes `Object.prototype` before page scripts, as `app.security.freezePrototype` does; the default follows the product `tauri.conf.json`. `--fixtures a.json,b.json` runs parity on part of the corpus, so a long job splits into short heavy jobs.

Jobs: `mutation`, `tracked`, `mouse`, `sync`, `replies`, `parity`, `all` (the six), and `bench` (quiet window only, like `../README.md`). `webgl` and `drill` open a visible window; jobs run hidden unless `--visible`.

To compare with Electron, use the reference reports in `results/electron/`. The Electron runner that recorded them (`conformance/terminal/electron/run.mjs`) was removed with Electron (KAI-084, 2026-12-02); it stays in git history before that change.

```sh
node conformance/terminal/tauri/compare.mjs conformance/terminal/tauri/results/electron/electron-mouse-refined.json conformance/terminal/tauri/results/wk-mouse.json --out conformance/terminal/tauri/results/compare-mouse.json
```

## Rules

- The page must never change a job's logic. A WKWebView difference is either an engine finding (log it with an owner) or a shim bug (fix the shim and its test).
- Results record the commit, the Tauri and wry pins, and the page (CSP or none).
- Timings from `bench` count only inside a quiet window the maintainer names; the six jobs and the WebGL check are correctness checks and count at any time.
- Never run the binary from the shared cargo target; `run.mjs` runs its private copy in `.bin/`.
- Write reports to the task's evidence folder or commit them under `results/`; never leave them only in `/tmp`.

## WebKit differences found (KAI-082, 2026-11-23 to 24)

| Difference | Effect | Resolution |
|---|---|---|
| A hidden WKWebView window is suspended by WebKit's default background policy | Jobs whose streams contain device queries hung until the watchdog | The harness sets `BackgroundThrottlingPolicy::Disabled`, like Electron's `backgroundThrottling: false`; the workbench window does the same (main 51b886f) |
| `app.security.freezePrototype` freezes `Object.prototype` before page scripts | `@xterm/xterm` 6.0.0 threw at load (`o.toString = s`, the override mistake) | D1: product ships the freeze off; `patches/@xterm__xterm@6.0.0.patch` and `patches/@xterm__addon-webgl@0.19.0.patch` make both load with it on |
| `style-src 'self'` without `'unsafe-inline'` | Every `<style>` element xterm creates was blocked (520 violations in one sync run) | Product CSP allows inline styles (KAI-077 fc599a1); 0 violations since |
| WebKit dispatches the textarea `focus` event on a synthetic click even without page focus | The vim mouse report starts with ESC [ I (DECSET 1004 focus-in) on WebKit only | Approved check refinement in `../focus-report.mjs` (mismatch M1) |
| Font metrics | Pixel-mode mouse reports give y = 42 px on WebKit, 45 px on Electron | Engine behavior; restored equals reference on each engine |
