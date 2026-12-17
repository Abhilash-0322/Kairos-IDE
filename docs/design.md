# Kairos system design

**Status:** draft 2026-11-10 (KAI-016). Condensed from the [master plan](technical-design-master-plan.md) §2 and §4; it records no new decision. Amended 2026-11-23 for the desktop shell change to Tauri 2 (the maintainer, 2026-11-23, KAI-073).
**Authority:** the master plan wins any conflict. This file is the readable overview; the master plan holds the specification.
**Living reference:** Focus Queue, the functional reference, is still changing. Check its current behavior before building against the harness and context parts: [M6](technical-design-master-plan.md), [M7](technical-design-master-plan.md), [M8](technical-design-master-plan.md), [M10](technical-design-master-plan.md), [M15](technical-design-master-plan.md), [M20](technical-design-master-plan.md), [P1](technical-design-master-plan.md), [P4](technical-design-master-plan.md), [P5](technical-design-master-plan.md), and [P11](technical-design-master-plan.md).

- **What:** how Kairos's parts fit together, shown as one flow chart, six core flows, and the rules every part must keep.
- **Why:** a reviewer can check the architecture against the [concept](concept.md) in one sitting before reading the 870-line master plan.
- **How:** each component maps to master plan modules (M-IDs), each flow to a pipeline (P-IDs), and each decision to evidence in the [research compendium](research.md) (E-IDs).

## Design summary

Kairos splits into processes by what must survive a crash. The desktop app, a Tauri 2 shell around a web front end, is only a client: it can quit while agents keep running. A coordinator service, `kairosd`, owns all domain state and is the only writer to the SQLite database. A small PTY host, `kairos-pty`, owns the agents' terminals, so a coordinator crash or upgrade spares them. A headless terminal model in `kairos-term`, supervised by the PTY host, keeps each session's screen for any client to reattach. Every client (app, CLI, provider hooks, remote devices) talks to the coordinator over one versioned protocol, KSP v1. Plans and documents stay ordinary files on disk; the database indexes them. Status always carries its source and age, and completion needs evidence.

## System flow chart

```mermaid
flowchart LR
  OP["Operator"]
  subgraph APP["Desktop app: M13 to M20"]
    UI["Web UI in the system webview:<br/>workbench, agent panes,<br/>tracker, files, plans, canvas"]
    MAIN["Tauri Rust core:<br/>windows, updates, KSP relay"]
  end
  CLI["kairos CLI and provider hooks"]
  REM["Remote device<br/>off by default: M12"]
  subgraph COORD["kairosd coordinator: M1"]
    KSP["KSP v1 endpoint: M4"]
    DOM["Domain services:<br/>tasks and agents M8, workspaces M9,<br/>context M6, library M7,<br/>analytics M10, reports M11, attention M20"]
    DBW["Database worker: M5"]
  end
  subgraph HOST["kairos-pty host: M2"]
    PTY["Native PTYs and process trees"]
    TERM["kairos-term: headless terminal model M3"]
  end
  AG["Agent CLIs in worktrees:<br/>Codex adapter, generic PTY adapter"]
  DB[("kairos.db and index.db")]
  FS[("Worktrees, context files,<br/>artifacts")]
  GIT["Git CLI"]
  OUT["Device notifications:<br/>OS, email, iMessage"]

  OP --> UI
  UI <-->|"Tauri channels, allowlisted KSP"| MAIN
  MAIN <-->|KSP v1| KSP
  CLI <-->|KSP v1| KSP
  REM -.->|"KSP over Tailscale or SSH"| KSP
  KSP --> DOM
  DOM --> DBW --> DB
  DOM <-->|"framed IPC, ownership contract"| PTY
  PTY <--> AG
  PTY -->|"ordered bytes and resizes"| TERM
  TERM -->|"snapshot at sequence N"| DOM
  AG -.->|"hooks and structured events"| KSP
  DOM --> GIT --> FS
  DOM --> FS
  DOM --> OUT
```

**Terminal model location (D1).** The maintainer decided on 2026-11-06 that the headless model runs in `kairos-term`, a separate process the PTY host owns and supervises. A coordinator crash therefore keeps a faithful screen to restore, and a model crash spares the agents. The [master plan](technical-design-master-plan.md) records it in §2.1, M1-M3, §5.1, §6, and §8.

## Components

| Component | Responsibility | Owns | Talks to | Modules |
|---|---|---|---|---|
| Desktop app | Shows and arranges views; sends commands | Windows, layout, Rust core bridge and KSP relay, focus model | Coordinator over KSP | [M13-M20](technical-design-master-plan.md) |
| KSP v1 | One versioned contract for every client | Framing, schemas, handshake, event cursors | All clients; coordinator | [M4](technical-design-master-plan.md) |
| Coordinator | Domain state, lifecycle, recovery | Domain services, operation journal, provider adapters | KSP, PTY host, Git, files, database worker | [M1](technical-design-master-plan.md) |
| Database worker | The single writer | `kairos.db`, `index.db`, migrations, backups | Coordinator only | [M5](technical-design-master-plan.md) |
| PTY host | Keeps agents alive | Native PTYs, process trees, byte order and sequence numbers per session, the `kairos-term` process | Coordinator; agent processes | [M2](technical-design-master-plan.md) |
| Terminal model (`kairos-term`) | Bounded screen state per session | Headless models, snapshots, device replies | Supervised by the PTY host; serves viewers through the coordinator | [M3](technical-design-master-plan.md) |
| Tasks and agents | Identity spine and status truth | IDs, lifecycle stages, observations, completion records | All domain services | [M8](technical-design-master-plan.md) |
| Workspaces | Safe repository mutation | Worktrees, branches, cleanup | Git CLI | [M9](technical-design-master-plan.md) |
| Context and library | Durable facts and artifacts | Context files, scoped data, content-addressed blobs | Files; launch pipeline | [M6, M7](technical-design-master-plan.md) |
| Analytics and reports | Measurement | Usage events, report runs | Database; library | [M10, M11](technical-design-master-plan.md) |
| Attention | Status surfaces and notifications | Attention projections, channel preferences, receipts | Tracker, panes, device channels | [M20](technical-design-master-plan.md) |
| Remote endpoint | Optional access from paired devices | Device keys, per-workspace authorization | Tailscale or SSH transport | [M12](technical-design-master-plan.md) |

## Key flows

1. **Launch an agent** ([P1](technical-design-master-plan.md)). The client sends `session.create` with a task ID. The coordinator records intent, provisions a worktree and branch, assembles token-budgeted context, and asks the PTY host to spawn the provider CLI. Hooks then confirm identity; a failed launch leaves a visible failed session, never a duplicate.
2. **Watch and reattach** ([P2](technical-design-master-plan.md)). The PTY host feeds ordered bytes to the model in `kairos-term`. A viewer installs a bounded snapshot at sequence N, then applies the tail after N exactly once. Both reach the viewer through the coordinator. A slow viewer re-snapshots instead of stalling the agent.
3. **Change state** ([P3](technical-design-master-plan.md)). Each command commits state, a semantic event, and a receipt in one transaction. Retries replay the receipt. Git and process side effects go through the operation journal.
4. **Capture a fact** ([P4](technical-design-master-plan.md)). When capture is on (the default), a fact is classified by scope, validated, budget-checked, and written under a lock. The next launch receives it.
5. **Tell the operator** ([P11](technical-design-master-plan.md)). A ranked observation becomes an attention event. Completion arms a notification only with evidence fields filled. Channels fire per the operator's preferences; focus never moves.
6. **Prototype a UI** ([P10](technical-design-master-plan.md)). An agent opens a self-contained HTML mockup in an unprivileged surface. The operator edits and clicks Save and Finish; the agent receives the actions as JSON.

## Invariants

Every module document must keep these. Rules 1 to 5 are master plan §2.1.

1. **The PTY host owns agents and has no database access.** A coordinator crash spares live agents; a PTY host crash keeps their records.
2. **One logical writer.** Only the database worker writes SQLite; clients and hooks send commands.
3. **Files and SQLite never share a transaction.** An artifact reaches its final path before its metadata commits.
4. **Spawn and Git run under the operation journal.** Intent first, then act, then record; an ambiguous result stops for review.
5. **Hooks outrank heuristics.** Hooks, then transcripts, then process liveness, then terminal text; exit codes never prove completion.
6. **Closing a view detaches.** Ending a process and resuming a provider conversation are separate, explicit actions.
7. **Preview content stays unprivileged.** Docking a preview never grants it the workbench bridge.
8. **Worktrees are not a security boundary.** No document may claim they confine agent commands.

## Failure boundaries

| Event | What survives | Recovery |
|---|---|---|
| View closes | Agent and screen | Reattach from snapshot and tail |
| UI exits or crashes | Agents, coordinator, drafts | Client restores from coordinator state |
| Coordinator crash or upgrade | Agents | Coordinator reconnects and reconciles from the journal |
| PTY host crash or reboot | Records, not processes | Explicit provider resume; commands never replay |
| Terminal model crash | Agents and PTYs | The host restarts `kairos-term` and rebuilds it from its retained ring; a gap is labeled, never shown as faithful |
| `index.db` corrupt | Everything else | Discard and rebuild |
| `kairos.db` corrupt | Backup and journal | Restore; keep the original for diagnosis |

Full table: master plan §5.1. Trust zones: master plan §2.2.

## Design decisions

| Decision | Choice | Evidence | Rejected |
|---|---|---|---|
| Desktop stack | Tauri 2 shell (Rust core, system webview) with the web front end: React, TypeScript, Dockview, CodeMirror 6, xterm.js (the maintainer, 2026-11-23, KAI-073) | [E8, E10, E23](research.md) | Electron (superseded 2026-11-23: no iOS or Android targets). GPUI (deferred; may return later as a second native KSP client) |
| Process split | PTY host apart from a TypeScript coordinator | [E8, E10, E16, E21](research.md) | One Node daemon; all-Rust daemon |
| PTY library | Rust portable-pty 0.9.0, selected by the conformance suite: G4 memory 92 MiB vs node-pty 452 to 456 MiB against a 200 MiB cap (the maintainer, 2026-11-12, KAI-006 SC13) | [E11, E21](research.md); `conformance/pty/SELECTION.md` | node-pty; choosing before a benchmark |
| Terminal state | Headless xterm plus serializer behind an owned adapter | [E8, E13](research.md) | Raw byte ring buffer; native model first |
| Terminal model location (D1) | `kairos-term`, a separate process owned and supervised by the PTY host | [E16](research.md) | A worker inside the coordinator, which dies with it |
| Storage | One SQLite database, one writer, WAL with full sync | [E3, E8, E11](research.md) | JSON blobs; per-workspace databases |
| Status | Source-ranked observations with expiry | [E5, E15](research.md) | Terminal-text heuristics |
| Remote | Tailscale or SSH as transport; Kairos authorizes | [E3, E6](research.md) | Tailnet membership as authorization |
| Focus Queue data | Clean break plus a separate import tool | [E21](research.md) | Shared writers; live tmux adoption |

## Open design questions

| Question | Owner | Gate |
|---|---|---|
| Should the database own generated context files? | [M6](technical-design-master-plan.md) document | Reconciliation drill |
| PTY host: decided 2026-11-12 (Rust portable-pty); open items are the remaining Rust gates before Phase 0 exit | KAI-006 | Phase 0 exit; Phase P: P.2 reconfirms |
| What are the real resource ceilings? | KAI-011 | Phase 0 re-baseline on Mac16,8 |
| Does ConPTY or the Ubuntu sandbox reopen a choice? | Phase P | Phase P gates |
| Which mechanism hosts the unprivileged preview surface under Tauri? | Outline 0.7 (candidates in [M13](modules/m13-desktop-shell.md) §9.4) | M13-C16 |
| Do WebView2 and WebKitGTK pass the 0.7 qualification list? | Phase P | Outline P.4 |

## Traceability

| Concept criterion | Components | Flows |
|---|---|---|
| [FC1, FC2](concept.md) | Tasks and agents, PTY host | 1, 3 |
| [FC3](concept.md) | PTY host, terminal model, coordinator | 2 |
| [FC4-FC7](concept.md) | Desktop app, context and library | 2, 3 |
| [FC8](concept.md) | Desktop app (canvas) | 6 |
| [FC9, FC11](concept.md) | Tasks and agents, attention | 5 |
| [FC10](concept.md) | Context and library | 4 |
| [FC12](concept.md) | Analytics and reports | 3 |
| [FC13](concept.md) | Remote endpoint | 3 |
