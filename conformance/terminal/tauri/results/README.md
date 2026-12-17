# KAI-082 WKWebView results

Reports from `../run.mjs --out` and `../compare.mjs --out`. Each report records its commit, the Tauri and wry pins, the page (product CSP or none), the renderer, and whether `Object.prototype` was frozen. Timing (`bench`) files count only from a quiet window the maintainer names.

| Folder | What it holds |
|---|---|
| `electron/` | The same jobs on Electron 45, recorded by the Electron runner (`conformance/terminal/electron/run.mjs`, removed in KAI-084; in git history before it), the reference each WKWebView result is compared with; `electron-parity-kai007.json` is KAI-007's parity baseline (2026-11-12, 305 cuts) |
| `freeze-off/` | The six jobs on WKWebView with `freezePrototype` off, as the product ships after decision D1 (2026-11-24) |
| `freeze-on/` | The six jobs on WKWebView with `Object.prototype` frozen (`run.mjs --freeze`) and the `patches/@xterm__*` patches applied, the proof for turning `freezePrototype` back on |
| `preview-on/` | The six jobs on a harness built with `tauri/unstable` (`run.mjs --unstable`), as the desktop builds since M19 turned the `preview` feature on by default (KAI-116, 2026-12-02); `compare-*-vs-freeze-on.json` shows every summary line equals `freeze-on/` (parity 305 of 305; sync 52 cuts, 0 failed) |

Parity runs in four chunks (`wk-p1`, `wk-p2`, `wk-p3a`, `wk-p3b`, split with `--fixtures`), so no single heavy job runs past about 15 minutes; `compare.mjs` merges them. `compare-*.json` lists every summary line that differs from Electron. The three that differ are engine behavior, listed with their resolution in `../README.md` ("WebKit differences found"): the pixel-mode mouse y (42 px on WebKit, 45 px on Electron, two lines) and the vim cut's leading focus report.

`freeze-off/wk-mouse.json` is the mouse run before the check refinement (vim cut fails on the focus report); `freeze-off/wk-mouse-prefocus.json` is the `--prefocus` diagnostic run. Both are kept as the record of mismatch M1.
