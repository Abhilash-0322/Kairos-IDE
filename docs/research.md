# Kairos research compendium

**Status:** draft 2026-11-10 (KAI-016). Compiled from the archived planning sources and the research logged in tasks KAI-001 to KAI-015; it adds no new research. Addendum 2026-11-23: E23 and the shell re-evaluation section record KAI-073's desktop shell decision.
**Authority:** evidence only. Decisions live in [`plan.md`](../plan.md) and the [master plan](technical-design-master-plan.md); where this file and they disagree, they win.

- **What:** every research question Kairos had to answer, the evidence that answered it, and what is still unverified.
- **Why:** the [system design](design.md) and the master plan cite this evidence, so a reviewer can check why each choice was made.
- **How:** one register of evidence items (E-IDs), each with a date, finding, and disposition; findings below cite those IDs.

## Research questions

| ID | Question | Why it matters | Status | Answered by |
|---|---|---|---|---|
| RQ1 | Which desktop stack renders terminals, editing, and previews on macOS, Windows, and Linux? | Sets every UI module | Answered; shell re-evaluated 2026-11-23 | E7, E8, E10, E3, E23 |
| RQ2 | How do agents survive a UI exit or coordinator crash? | The product's central promise ([FC3](concept.md)) | Answered on paper; Phase 0 tests it | E5, E8, E12, E16 |
| RQ3 | How does a client reattach to a terminal with the same screen? | Faithful reattach is required for [FC3](concept.md) | Answered on paper; KAI-007 tests it | E8, E13, E16 |
| RQ4 | Where does operational state live, and how does it stay durable? | Recovery and multi-writer safety | Answered | E3, E8, E11, E12 |
| RQ5 | How does agent status stay truthful? | Guessed status caused seven Focus Queue bugs | Answered | E4, E5, E15 |
| RQ6 | How do agents get durable context without token bloat? | [FC10](concept.md) and launch cost | Mechanism answered; budget values open | E14, E16 |
| RQ7 | How is the workbench arranged and restored? | [FC4](concept.md) | Answered | E9 |
| RQ8 | How do per-agent worktrees stay safe to create and clean up? | Work loss is a critical risk | Answered | E3, E6, E12, E14 |
| RQ9 | How is remote access secured? | [FC13](concept.md); exposure of a local control plane | Answered | E3, E6 |
| RQ10 | How are builds packaged, signed, and updated per user? | Install and update must not kill agents | macOS answered on Electron and re-proved on Tauri in outline 0.7 (KAI-081, 2026-11-24), except M13-C12 cold start, which waits for a quiet-window run; Linux decided, untested | E16, E18, E21, E23 |
| RQ11 | What hardware and method make performance budgets trustworthy? | Budgets mean nothing on a noisy machine | Answered for macOS | E8, E18, E19, E22 |
| RQ12 | Which agent providers come first? | Adapter cost | Answered | E12, E21 |
| RQ13 | How is token use measured without recording prompts? | [FC12](concept.md) | Answered | E14 |

## Evidence register

Evidence types: **source** is an archived planning document; **upstream** is vendor docs or registries; **local** is a read of Focus Queue state or code. A **test** is a command that ran, and **owner** marks the maintainer's decision. Dispositions follow master plan §10.

| ID | Source | Type | Date | Key finding | Disposition |
|---|---|---|---|---|---|
| E1 | Original vision | source | 2026-07 | A spatial agent map, popup IDE, approval buttons, phone use over Tailscale | Inspiration; spatial items deferred |
| E2 | ECC product boundaries | source | 2026-07 | The core unit is an isolated workspace, not an editor tab or a chat; it must work for a human before agents | Boundary language adapted |
| E3 | ECC architecture decisions | source | 2026-07 | ADR-006 Git CLI mutates; ADR-007 one worktree per task workspace; ADR-010 SQLite WAL, one writer; ADR-015 Tailscale is transport only | Invariants adopted; Rust/GPUI/protobuf scope not adopted |
| E4 | ECC technical design | source | 2026-07 | Event journal, not event sourcing; trust zones; completion record separates claimed from verified outcome | Patterns adapted to Electron/TypeScript |
| E5 | Terminal infrastructure study | source | 2026-07-22 | dmux, tmux-ide, Zellij, and Pi: hooks before heuristics, explicit input ownership, sessions that outlive the client | Contracts borrowed; no multiplexer adopted |
| E6 | ECC risk register | source | 2026-07 | 25 risks; the critical ones are work loss in cleanup, secret leakage, prompt injection, and remote exposure | Applicable risks carried into master plan §9 |
| E7 | FOC-069 Draft 2 | source | 2026-10-27 | Permanent Electron; raw byte streams; an earlier Rust daemon | Comparison input; raw-stream-only protocol rejected. Electron shell superseded 2026-11-23 (KAI-073); see E23 |
| E8 | FOC-079 stack and storage decision | source | 2026-10-27 | Electron, React, Dockview, CodeMirror 6, and xterm.js, over a separate daemon with node-pty, headless xterm, and SQLite. Daemon language, PTY library, terminal model, and renderer are separate choices | Adopted as the architecture blueprint. Electron shell superseded 2026-11-23 (KAI-073); see E23 |
| E9 | FOC-079 Dockview scope | source | 2026-10-27 | Dockview earns its place only through rearrangement; wrap it in one host layer; prove it with a four-panel move test | Adopted for [M14](technical-design-master-plan.md) |
| E10 | FOC-079 cross-analysis | source | 2026-10-27 | All prior plans agree runtime ownership must survive the UI; they differ on terminal state, platform software, and Swift/tmux lifetime | Rationale preserved |
| E11 | Registry reads (KAI-001 log) | upstream | 2026-11-05 | Electron 45.2.3; xterm 6.0.0; node-pty 1.1.0 prebuilds cover darwin and win32 only; portable-pty 0.9.0 last released 2025-02-11; better-sqlite3 13.0.3 bundles SQLite 3.53.4 | Pinned in master plan §0 |
| E12 | Focus Queue state reads (KAI-001 log) | local | 2026-11-05 | Sessions: 183 Codex, 57 Claude, 1 Kimi. 238 install backups use 8.9 GB against 79 MB of tasks. 8 live tmux sessions; 26 worktree folders | Drove Codex-first, retention rules, cleanup preview |
| E13 | addon-serialize 0.14.0 source review and restore test (KAI-001; KAI-005 D3 memo) | test | 2026-11-06 | The serializer omits mode 1006, hyperlinks, titles, charsets, tab stops, saved cursor, and cursor style; a test showed it does not restore the scroll region | Adapter must restore eight items (D3) |
| E14 | Focus Queue mechanisms (KAI-002) | local | 2026-11-05 | Scoped data placement, prompt usage metrics, transcript usage, durable library, UI canvas, and tmux recall are proven in production | Ported; master plan §8 |
| E15 | Focus Queue bug history | local | to 2026-11 | Seven guessed-status tickets (FOC-007/025/038/044/050/053/065) | Hooks outrank heuristics ([design](design.md) invariant 5) |
| E16 | D1-D5 decisions (KAI-005) | owner | 2026-11-06 | Service managers kill a dead job's process group, so the PTY host needs its own unit. Full scope budgets (7,000 B, about 1,750 tokens) exceed X = 800 by 2.2 times. A deb install needs admin | D1-D5 adopted. D1 is in the master plan (2026-11-10); D2-D5 amendments are pending in KAI-005 |
| E17 | KAI-014 cold review | test | 2026-11-06 | 78 findings on six module drafts: 5 blocking, 57 should-fix, 16 notes; none reopens an architecture choice | Dispositions in KAI-005 |
| E18 | KAI-003 decision memo and state reads | local | 2026-11-06 | This Mac has 0 signing identities; branch protection returns 403 on GitHub Free; cloud VMs lack the 60 Hz display the echo method needs | Windows and Linux deferred to Phase P; hosted CI parked |
| E19 | Quiet-state preflight (KAI-003 SC4) | test | 2026-11-06 | The check refused a run at load 16: 13 of 20 checks failed; 29 unit tests pass | Benchmarks run only in a quiet window |
| E20 | Scaffold toolchain (KAI-004 log) | test | 2026-11-06 | pnpm 12.18.0 breaks under Corepack 0.34, so pnpm 11.28.9 is used; node-pty and better-sqlite3 load under Node and Electron-as-Node on macOS | Toolchain pins in KAI-004 |
| E21 | The maintainer's decisions ([`plan.md`](../plan.md) table; 2026-11-06 directives) | owner | 2026-11-05 to 2026-11-06 | 33 sub-decisions; four differ from the recommendation (resource targets, conflict UX, clean break, Codex-only) | Law for the master plan |
| E22 | Machine load incident (project data) | local | 2026-11-06 | Load near 190 from CI runs and agents preceded a forced restart | Heavy jobs run one at a time at background priority |
| E23 | Shell re-evaluation (KAI-073 log) | owner | 2026-11-23 | The Electron shell is 525 lines and the renderer a stub on `main`. Tauri 2 ships iOS and Android targets; Electron has none. GPUI has no embedded browser engine, no npm editor or terminal ecosystem, and no official mobile support | Tauri 2 replaces Electron (the maintainer, 2026-11-23, KAI-073); GPUI deferred as a possible second native client. See the addendum below |

## Findings by topic

**Process topology (RQ2).**
- Today tmux keeps agents alive when Focus Queue crashes. A single daemon would lose that, because a dead PTY owner takes its sessions with it (E10, E12).
- Crash boundaries therefore drive process boundaries: a small PTY host owns agents, and a TypeScript coordinator owns domain logic (E8, E21).
- Service managers kill a dead job's process group, so the PTY host must be its own service unit, not a child of the coordinator (E16).

**Terminal fidelity (RQ3).**
- A raw byte ring buffer cannot restore modes or the alternate screen; bounded snapshots plus an ordered tail can (E8, E7 rejected).
- The standard serializer skips state that real TUIs depend on; an owned adapter must restore it, and each gap is tested by name (E13).

**State and storage (RQ4, RQ8).**
- SQLite with one logical writer fits related task, agent, and workspace state; plans and documents stay files (E3, E8).
- Focus Queue's backup pile-up (8.9 GB against 79 MB of data) makes retention a requirement (E12).
- Git and process actions cannot join a database transaction, so an operation journal records intent first (E3, E4, E6).

**Status and attention (RQ5).**
- Hooks and structured events must outrank transcript inference, process liveness, and terminal text (E5, E15).
- A completion record separates the claimed outcome from validation artifacts; notifications key off that split (E4).

**Context and cost (RQ6, RQ13).**
- Focus Queue's scoped data, usage metrics, and transcript scanning already work and port forward (E14).
- Full per-scope budgets exceed the token target, so a deterministic per-launch selection with a cap is required; the values stay provisional (E16).

**Platform and delivery (RQ10, RQ11).**
- Only electron-builder offers updates on every target; daemons live in a versioned per-user folder so updates never replace a running binary (E21).
  - Superseded 2026-11-23 (KAI-073): the Tauri bundler and `tauri-plugin-updater` replace electron-builder. The versioned per-user folder stays (E23).
- Benchmarks need a quiet, named machine; a load check now refuses noisy runs (E19, E22).
- Windows and Linux evidence is deferred; ConPTY and Ubuntu sandbox problems may surface late (E18).

## Options considered

The full option sets, with pros, cons, recommendations, and the maintainer's choice for all 33 sub-decisions, live in the [`plan.md`](../plan.md) planning baseline table. D1 to D5 options live in the KAI-005 decision memo. This file does not repeat them.

## Prior art

| Project | Copy | Do not copy |
|---|---|---|
| Focus Queue | Task/agent identities, context folders, scoped data, cleanup contract, canvas loop | tmux dependency, 60-second polling, guessed status |
| tmux-ide | Truthful attention state, progressive adoption, careful restore | Terminal-shaped coordination as the product core |
| dmux | Worktree-per-agent cockpit | Weak recovery and identity |
| Zellij | Headless sessions that outlive clients; remote observation | Its plugin system as an IDE host |
| Pi | Structured agent lifecycle instead of terminal inference | Session trees as project truth |
| ECC IDE plans | Ownership, recovery, and transaction invariants | Rust/GPUI client, editor-engine program |

Sources: E5, E10, E14.

## Gaps and unverified claims

| Claim | State | Gate that tests it |
|---|---|---|
| Every performance number in master plan §5.2 | Budget, not measured | Phase 0 re-baseline (KAI-011) |
| node-pty versus portable-pty | No benchmark run | Conformance suite (KAI-006) |
| Snapshot restore matches live screens | Eight items specified, not yet passing | Fidelity corpus (KAI-007) |
| Agents survive UI exit under launchd | Not tested | Survival spike (KAI-010) |
| Webview WebGL context caps: WKWebView now, Chromium-based WebView2 in Phase P (Chromium's cap under Electron until 2026-11-23) | Exact values unverified | Outline 0.7 on WKWebView; outline 3.2; Phase P for WebView2 and WebKitGTK |
| xterm.js WebGL and DOM renderers, IME composition, clipboard, and KSP channel throughput under flood on WKWebView | Not tested | Outline 0.7 |
| Tauri build meets installer < 300 MiB and cold start < 3 s; update and uninstall drills spare running daemons | Measured on Electron (0.3), not on Tauri | Outline 0.7 |
| The Tauri updater drill runs on an ad hoc signed build | Not verified (Squirrel.Mac's refusal was Electron-specific) | Outline 0.7 |
| Unprivileged preview surface mechanism (multi-webview may need Tauri's `unstable` feature; separate window or sandboxed iframe are the alternatives) | Not verified | M13 document; outline 0.7 |
| Conflict auto-merge error rate | Not measured | Phase 3 editing gate |
| Codex hooks are safe to trust | Not reviewed | Phase 1 |
| Kimi adapter through `kimi acp` | Not tested | Post-MVP provider wave |
| deb and AppImage behavior on Ubuntu 24.04/26.04 | Decided, not tested | Phase P (P.4) |
| ConPTY lifecycle on Windows 11 | Not tested | Phase P |

## Addendum 2026-11-23: desktop shell re-evaluation

The maintainer re-opened RQ1 in KAI-073. Tauri 2 replaces Electron 45.2.3 as the desktop shell (the maintainer, 2026-11-23, KAI-073). E7 and E8 keep their record; only their shell choice is superseded. The web front end and the daemon side do not change.

**Why Tauri 2 now (E23).**
1. Cheapest now: the Electron shell is 525 lines and the renderer a stub on `main` (2026-11-23). Switching costs least before the workbench modules (M14 to M20) exist.
2. No lost functionality: the web front end (React, Dockview, CodeMirror 6, xterm.js, HTML previews) carries over unchanged.
3. Mobile: the maintainer requires native iOS and Android integration (2026-11-23). Tauri 2 ships iOS and Android targets; Electron has none.
4. Fit and footprint: the Rust core matches the Rust PTY host, and no Chromium ships in the bundle.
5. Accepted cost: Kairos loses the one-engine qualification that FOC-079 §2 (E8) chose Electron for. macOS gates on WKWebView only; WebView2 and WebKitGTK qualify in Phase P. Late webview defects on Windows or Linux are an accepted risk.

**Why not GPUI (E23).** GPUI stays rejected for the v1 shell. It has no embedded browser engine, so the M19 HTML prototype canvas and HTML plan and preview rendering would need a second UI stack. It has no npm editor or terminal ecosystem, and Zed's editor and terminal crates are GPL-3.0. It has no official mobile support. All domain logic sits behind `kairosd` and KSP, so a GPUI client may return later as a second native KSP client (the maintainer, 2026-11-23, KAI-073).

**Still unverified.** The gaps table above lists the open checks; outline 0.7 and Phase P close them.

## Provenance

The archived planning sources are kept privately; the [evidence index](evidence/README.md) lists what each one contributed. Task evidence stays in each task's folder under the Focus Queue support directory.
