# Phase 0 amendment proposals

**Status:** amendment batch applied 2026-11-06 (KAI-005). The maintainer decided D1-D5 the same day; the rows they gate are adopted, and the Approve-gated rows land in the same batch under KAI-012's one-batch process with the maintainer's sign-off at the single merge review. Master plan §8/§9 and `plan.md` now carry the decisions. Nothing is withdrawn: the go/no-go page removal moots none of these proposals, which never referenced the page.

**What this is.** Every change the six module documents need from the master plan, `plan.md`, or a task spec, with exact text. Once the maintainer decides, each row applies mechanically and this file records the outcome.

**Scope update.** The maintainer moved Windows and Linux to unscheduled Phase P, and parked hosted CI, after this register was first drafted (`42bba17`, `add8869`, `2119327`). Rows below reflect that. Every "replace" target was re-checked against `main` on 2026-11-06.

**How to read a row.** "Gate" names the decision that released it. `D1` to `D5` are decided in the KAI-005 evidence folder (`d1-d5-decisions.md`). "Approve" means it needed the maintainer's yes but no design choice.

## Register

| ID | Subject | Source | Gate | State |
|---|---|---|---|---|
| AP-01 | Headless model lives in `kairos-term` under the PTY host | D1 | D1 | **Adopted 2026-11-06 (D1)** |
| AP-02 | Standalone Node; PTY host is its own service unit | D2 | D2 | **Adopted 2026-11-06 (D2)** |
| AP-03 | Declared fidelity set; correct `plan.md` scroll-region claim | D3 | D3 | **Adopted 2026-11-06 (D3)** |
| AP-04 | Hard per-launch cap and selection; P4 budget stage | D4 | D4 | **Adopted 2026-11-06 (D4; X and H are config defaults, not ratified gates)** |
| AP-05 | Linux install and sandbox guarantee | D5 | D5, which no longer gates Phase 0 | **Adopted 2026-11-06 (D5; tested at Phase P: P.4)** |
| AP-06 | Stale "three platforms" wording | KAI-002 gap 1 | None | **Settled by Phase P** |
| AP-07 | Logout row in §5.1 | KAI-002 gap 2 | Approve | **Adopted 2026-11-06 (batch)** |
| AP-08 | Update path per target, including ZIP | KAI-002 gap 3 | Approve | **Adopted 2026-11-06 (batch)** |
| AP-09 | Hidden-panel memory in §5.2 | KAI-002 gap 4 | Approve | **Adopted 2026-11-06 (batch)** |
| AP-10 | Signing lead time in §9 | KAI-002 gap 5 | Approve | **Adopted 2026-11-06 (batch)** |
| AP-11 | Mode 2026 guaranteed but skipped by addon-serialize | KAI-002 gap 6 | D3 | **Adopted 2026-11-06 (D3; closed by AP-03)** |
| AP-12 | §2.2 socket authentication matches what Node can do | KAI-005 finding | D2 | **Adopted 2026-11-06 (D2)** |
| AP-13 | Query replies include adapter-answered OSC colours | KAI-005 finding | D3 | **Adopted 2026-11-06 (D3)** |
| AP-14 | P2 diagram: "live deltas" are ordered bytes, relayed by the coordinator | KAI-005 finding | D1 | **Adopted 2026-11-06 (D1; also covers KAI-014 N4)** |
| AP-15 | §0 has no exact `electron-updater` pin | KAI-005 finding | Approve | **Adopted 2026-11-06 (batch)** |
| AP-16 | `usage_events` needs a revision and a detail column | KAI-005 finding | Approve | **Adopted 2026-11-06 (batch)** |
| AP-17 | M6 cross-process locking uses M1's SQLite-based lock | KAI-014 S16 | Ruling recorded | **Adopted 2026-11-06 (S16 ruling)** |
| AP-18 | Non-UTF-8 path limit recorded against §2.3 | KAI-014 N2 | None; a v1 limit | **Adopted 2026-11-06 (N2)** |

All six KAI-002 gaps are carried or settled. None is dropped.

## AP-01. Headless model location (D1)

- **§2.1 diagram.** Move `TermW` out of subgraph `Daemon` into subgraph `PtyHost`, relabelled `kairos-term: supervised model process, headless xterm models`. Delete edge `Domain --> TermW`. Keep edge `PTY -->|output + resize, one session order| TermW`.
- **§2.1 rule 1.** No change. It already says the PTY host owns terminal state.
- **M1 Purpose.** Replace `(bundled Node runtime, better-sqlite3, headless xterm)` with `(bundled Node runtime, better-sqlite3)`.
- **M1 Owns.** Delete `the terminal state worker;`.
- **M2 Owns.** Replace `and the headless terminal model feed` with `and `kairos-term`, the supervised process holding the headless models`.
- **M2 Functionality, third bullet.** Replace with `Keep CPU-intensive terminal parsing in `kairos-term`, a supervised child process with a bounded worker pool and one ordered message stream per session.`
- **M3 Owns.** Replace `(inside the coordinator's terminal state worker), snapshots, stream sequence numbers, and the reattach contract` with `(inside `kairos-term`, a process supervised by the PTY host), snapshots, and the reattach contract; the PTY host assigns stream sequence numbers`. M2's Functionality already serializes one session order, so the two sections conflict as written.
- **§5.1, new row after "PTY host crash or OS reboot":** `| Terminal model process crash | PTYs and agents continue; the host restarts the model and rebuilds it from the retained ring; a rebuild that cannot reach the stream start is marked as a gap, never silently presented as faithful |`
- **§6 layout.** Add `kairos-term/  # headless model process (M3); supervised by kairos-pty` under `services/`.
- **§8, new row:** `| Terminal model location | `kairos-term` process owned by the PTY host | The maintainer, D1 (KAI-005) |`

## AP-02. Daemon runtime and topology (D2)

- **§0 stack table, new row after PTY layer:** `| Daemon runtime | Standalone Node 24.22.2, signed, staged in a versioned per-user folder | D2 (KAI-005) |`
- **M1 Purpose.** Replace `bundled Node runtime` with `standalone pinned Node runtime`.
- **§2.1 subgraph label.** Replace `TypeScript on bundled Node` with `TypeScript on standalone Node`.
- **§2.3 Service ownership row.** macOS `Two per-user LaunchAgents`. Windows `Two per-user scheduled tasks`. Linux `Two systemd user services; documented fallback`.
- **M1 Functionality, fourth bullet.** Replace `as a child-equivalent independent process` with `as an independent service unit, started on demand through the service manager and never restarted automatically`.
- **§8, new row:** `| Daemon runtime and topology | Standalone Node; PTY host is its own service unit | The maintainer, D2 (KAI-005) |`

## AP-03. Declared fidelity set (D3)

- **M3 Functionality, second bullet.** Append: `The adapter restores what the serializer omits: mouse encoding 1006 and 1016, scroll region, cursor visibility, synchronized output, saved cursor, charsets, cursor style, and tab stops. Palette changes, DECSCA, REP across a cut, and scrollback beyond the snapshot cap are approximate, by name. See the M3 module document.`
- **M3 Functionality, fourth bullet.** Replace `(mode 1006), which the serializer omits` with `(mode 1006) and the other items above, which the serializer omits`.
- **§8 Snapshot fidelity row.** Replace `Declared conformance set + corpus; mode 1006 restored` with `Declared conformance set + corpus; eight named items restored, four approximate`.
- **`plan.md`, Terminal recovery row, Snapshot fidelity recommendation.** Replace `Source review: the addon restores both buffers, cursor, colors, listed modes, and scroll region.<br/>It omits SGR mouse encoding (mode 1006), hyperlinks, titles, charsets, and tab stops.` with `Source review (0.14.0): the addon restores both buffers, cursor position, colors, and listed modes.<br/>It omits mouse encoding (1006, 1016), scroll region, cursor visibility, mode 2026, saved cursor, charsets, tab stops, cursor style, hyperlinks, and titles.`

## AP-04. Launch cap and selection (D4)

- **M6 Live proactive data storage, token budget bullet.** Append: `A hard per-launch cap of X - 1 tokens bounds every launch. A deterministic selection order chooses whole facts; facts left out stay on disk and the launch block names them. See the M6 module document.`
- **P4 diagram, node `Bud`.** Replace `Budget check:<br/>scope file byte cap +<br/>launch-context token budget < X` with `Budget check:<br/>scope file byte cap`.
- **P4 diagram, node `Launch`.** Replace `Injected into next agent launch context P1` with `Selected under the launch cap,<br/>injected into next agent launch P1`.
- **§8, new row:** `| Scoped data launch cap | Per-scope byte budgets kept; hard cap X - 1 tokens; deterministic selection | The maintainer, D4 (KAI-005) |`
- **§9 Scoped-data X row.** Append to State: `Launch cap follows X.`

**D4 rider (2026-11-06).** X starts at 800 and H at X - 1 as ordinary config defaults, not ratified gates. B1's "average < X" is an instrumentation target, not a pass/fail gate, until outline 4.3 re-baselines X from real placements. If the values are wrong, config changes; the selection algorithm does not.

## AP-05. Linux install and sandbox (D5)

- **M13 Functionality, second bullet.** Replace `Per-user install without admin rights.` with `Per-user install without admin rights on macOS and Windows. On Ubuntu, deb is the supported path and needs admin at install and at each update; AppImage is best effort and its sandbox state is reported.`
- **§8 Packaging row.** Replace `per-user installs;` with `per-user installs on macOS and Windows; deb needs admin on Ubuntu;`.
- **§9, new row:** `| Ubuntu deb sandbox and update prompts | deb sandbox expected through the shipped AppArmor profile; not verified on real 24.04 and 26.04 | Phase P, outline P.4 |` [Superseded 2026-11-23, KAI-073: Tauri replaces Electron; see master plan M13.]
- **`plan.md`, Desktop row, Packaging recommendation.** Replace `Install per user, without admin rights.` with `Install per user, without admin rights, on macOS and Windows. Ubuntu deb needs admin at install and each update.`
- **KAI-005 task plan, D5.** Replace `needs admin once` with `needs admin at install and each update`.

## AP-06. Stale "three platforms" wording (settled)

**No action needed.** The maintainer's Phase P decision settled this. Commits `42bba17` and `add8869` on `main` rewrote every affected line in the master plan and outline, and a search of `main` on 2026-11-06 finds no remaining "all three" or "three platforms". The release-blocking set stays four lanes, and it now blocks public launch only.

## AP-07. Logout row in §5.1

**New row after "PTY host crash or OS reboot":**

`| User logout | Agents end on macOS and Windows, and on Linux unless linger is enabled; records survive; UI offers explicit provider resume at next login; never replay commands |`

**Why.** A per-user service belongs to the login session. The promise above is **not verified**. KAI-010 SC12 replaces the macOS part with measured behavior before Phase 0 closes. Windows and Linux stay not verified until `Phase P: P.5`.

## AP-08. Update path per target, including ZIP

**M13 Functionality, new bullet after the packaging bullet:**

`Update paths: macOS uses the ZIP through electron-updater, and the DMG is first install only; Windows uses NSIS; Ubuntu deb updates elevate through pkexec or sudo; AppImage replaces its own file. Each target states its path in the M13 module document.` [Superseded 2026-11-23, KAI-073: Tauri replaces Electron; see master plan M13.]

**Correction to a task spec.** KAI-008 R3 says ZIP is a target "which electron-updater cannot serve". Source shows the reverse: `MacUpdater.js:81` requires ZIP, and DMG is the format it cannot use. KAI-012 carried this into KAI-008's scope change block, and M13 states the correct path. Phase 0 proves the macOS path only. `Phase P: P.4` proves the others.

## AP-09. Hidden-panel memory in §5.2

**§5.2, in the "30 sessions, four visible" row, Method column, append:** `Hidden-pane cost reported separately: 26 hidden sessions hold a model and no renderer or GPU resources.`

**Why.** The PRD requires qualification with visible and hidden panels. §5.2 covers hidden panes only by implication. KAI-011 SC14 sets the disposition. M3-C10 gives the per-model measure.

## AP-10. Signing lead time in §9

**§9, new row:**

`| Apple identity lead time | Apple Developer ID has external lead time, and enrollment may need separate approval | KAI-003; blocks the start of KAI-008 |`

Windows and Linux signing lead time moved to `Phase P: P.1`, which the outline already records.

## AP-11. Mode 2026 (D3)

M3 guarantees synchronized output, and addon-serialize skips it as temporary. KAI-007 SC16 already makes restoration a gate. AP-03 closes this: the adapter restores it, and M3 section 5 states how. No separate master plan text is needed beyond AP-03.

## AP-12. Socket authentication (D2)

**§2.2, fourth bullet.** Replace `Socket authentication (UDS peer credentials / named-pipe ACL, plus a per-install token file)` with `Socket authentication (a private directory on Unix / a current-user pipe ACL on Windows, plus a per-install token file)`.

**Why.** Node's `net` module exposes no peer credentials (tested: no such API on `net.Socket`). KAI-006 R2 requires both host candidates to use one contract, and the coordinator is TypeScript regardless. On Unix a `0700` directory gives the same refusal, enforced by the kernel at connect.

**The Windows gap.** libuv creates pipes with a NULL security descriptor (`src/win/pipe.c`, read 2026-11-06). Node offers no way to supply one. Microsoft documents that default as granting read access to Everyone (**not tested on Windows**). M1 section 4 states the required outcome, and `Phase P: P.5` proves it. The Unix half of this proposal still applies in Phase 0.

## AP-13. Query replies (D3)

**M3 Functionality, third bullet.** After `the headless model is the sole source of automatic PTY query replies`, add `; the adapter answers OSC 4, 10, 11, and 12 colour queries from the session palette, because headless xterm has no reply path for them`.

**Why.** Tested on `@xterm/headless` 6.0.0: DA1, DA2, DSR, CPR, DECRQM, and DECRQSS reply. OSC colour queries do not. The reply code sits in the browser build only.

## AP-14. P2 diagram wording (D1)

**P2 diagram.** Replace `Model -->|live deltas| View` with `PTY -->|ordered bytes, seq N, via kairosd| View`. Replace `Model -->|"bounded snapshot at seq N"| View` with `Model -->|"bounded snapshot at seq N, via kairosd"| View`.

**Why.** §8 rejects a cell-delta protocol, so "live deltas" misleads. Live output is the raw ordered stream, and clients reach the host only through the coordinator.

## AP-15. Exact `electron-updater` pin

**§0 Packaging row.** Replace `electron-builder 26.18.0 + electron-updater:` with `electron-builder 26.18.0 + electron-updater <exact version from KAI-004 SC4>:`. [Superseded 2026-11-23, KAI-073: Tauri replaces Electron; see master plan M13.]

**Why.** §0 says all versions are pinned exactly, but this one has no version. On 2026-11-06 npm tag `latest` is 6.8.11, and tag `v26` is 6.8.12. KAI-004's dated pin table is the right owner, so this file names no value.

## AP-16. `usage_events` schema

**M5 minimum schema, `usage_events` row.** Replace `id, ts, source,` with `id, revision, ts, source,`, and append `, component_detail (JSON, variable payload)`.

**Why.** M10 says a late correction appends a record with the same `id` and the latest revision wins, so `id` alone cannot be the key. `component_detail` holds the launch-selection values, which only the `scoped_context` component has. M5's document is out of scope for KAI-005, so this stays a proposal for that document's author.

## AP-17. M6 cross-process locking (KAI-014 S16)

- **§3 M6 fact contract bullet.** Replace `atomic writes under file locks` with `atomic writes under M1's SQLite-based cross-process lock`.

**Why.** KAI-014 S16, fix with ruling: M6 uses M1's SQLite-based cross-process lock rather than its own lock files, so locking has one tested owner. Applied to the master plan in the 2026-11-06 batch; the M6 module document carries the same ruling.

## AP-18. Non-UTF-8 path limit (KAI-014 N2)

- **§2.3 path handling row, Linux cell.** Replace `Case-sensitive, non-UTF-8 filenames` with `Case-sensitive, non-UTF-8 filenames; spawn refuses non-UTF-8 paths with E_INVALID_ARGUMENT (v1 limit)`.

**Why.** KAI-014 N2: M2's spawn contract returns `E_INVALID_ARGUMENT` for non-UTF-8 values, so a Linux worktree path with non-UTF-8 bytes cannot spawn, and the master plan's path row did not say so. The limit first matters at Phase P, when the Linux lanes exist.
