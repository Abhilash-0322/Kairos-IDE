# Kairos product requirements

Status: finalized planning baseline, consolidated 2026-11-05. This document records intended behavior, not shipped or tested capability. The [technical design master plan](docs/technical-design-master-plan.md) is the authoritative module/pipeline specification; this PRD defines product scope and acceptance intent. Where they conflict, the master plan wins until this document is amended.

> **Living reference — Focus Queue is still in active development.** Focus Queue is the functional reference for Kairos and is changing as it is built, so this PRD (and the master plan) may not reflect its latest behavior. Requirements covering the agent harness and context management (scoped data, context files, resource library, task and agent organization, token analytics, agent sessions, and attention) are the most likely to be outdated or incomplete. Check current Focus Queue behavior before relying on them. Background engineering requirements are less affected.

## Product and user

Kairos is a cross-platform agent development workbench and IDE. It gives one operator an inspectable, recoverable place to manage projects, tasks, agent sessions, execution workspaces, files, plans, and prototypes.

The initial experience resembles Focus Queue, with richer agent and file views, occasional editing, UI prototyping, and plan viewing. The product supports native macOS, Windows, and Linux workflows. WSL is an optional runtime for tooling that requires Linux, never a substitute for native Windows operation.

Supported matrix (release-blocking): macOS 15+ arm64, Windows 11 x64, Ubuntu 24.04 and 26.04 x64. Best effort: Windows 11 arm64, Windows 10 22H2, Linux arm64, Fedora. Release-blocking means blocking public launch: Windows and Linux are validated in a pre-launch phase with no date set, so earlier phases gate on macOS.

## Problem

Agents, conversations, terminal processes, worktrees, documents, and validation evidence currently live across multiple tools. Users lose time locating the right session, understanding its status, reviewing its output, and recovering work after a view or application closes. Provider token spend and latency are likewise invisible without hand-collecting transcripts.

## Required first-release outcomes

| Workflow | Intended outcome | Acceptance |
|---|---|---|
| Inspect work | Navigate project, task, agent, and workspace relationships | Stable identity, ordering, provenance, and clear unknown/stale states |
| Control a session | Open, attach to, interact with, stop, or explicitly resume an agent | Native process control; no duplicate agent from ambiguous identity |
| Recover the UI | Close or restart a client while agents continue | Independent daemon lifetime and faithful terminal reattachment |
| Arrange a workspace | View a terminal, plan, file, and preview together | Dock, resize, switch, save, and restore without losing content |
| Inspect files | Browse the owning workspace's hierarchy and inspect content | Correct workspace paths, external-change detection, large-file bounds |
| Edit occasionally | Make focused source/configuration/Markdown edits | CodeMirror 6, undo, draft preservation, explicit disk-conflict handling |
| Read plans and evidence | View agent plans and inspect linked artifacts | Authored files retained, readable rendering, exact resource identity |
| Prototype UI | Inspect a prototype and communicate changes back to its agent | Unprivileged preview surface; structured JSON hand-back to the agent |
| Review changes | Inspect workspace changes and validation evidence | Git facts and evidence distinguish claims from verified outcomes |
| Measure the product | See token usage, performance, activity, and latency as reports | Benchmarks and reports from the master plan's M10/M11 with named hardware and methods |

## MVP functionality

The definitive per-item modules, pipelines, and success criteria live in the master plan's section 1.1. Summary:

**Backend:** live proactive scoped data storage (user/task/project; toggle-able, default on; < X tokens avg injected per launch, provisional X = 800; ≥ 97% placement accuracy) · central context files per task/project/user · agent resource library (context, evidence, links) · task-based agent organization · Tailscale integration (transport only, off by default) · token usage analytics · isolated sessions and branches per agent session (sandboxing post-MVP) · custom daemon (`kairosd` coordinator + `kairos-pty` host) · custom protocol (KSP v1) · SQLite app data (one writer, WAL FULL).

**Frontend:** native dynamic agent panes (Dockview) · agent completion notifications keyed to explicit evidence · sidebar task tracker · rapid UI prototype editor (canvas).

**Reports:** token usage benchmarks · performance benchmarks · user reports · latency report.

## Functional requirements

1. Projects, tasks, agents, workspaces, provider conversations, and runtime generations have separate stable identities.
2. Agent status records its source and freshness. Terminal text and process liveness cannot alone establish successful completion.
3. A background service owns native PTYs and process lifecycle independently of the desktop UI; the PTY-owning process is separate from the domain coordinator.
4. Terminal state remains bounded and supports ordered, faithful snapshots and stream reattachment for an explicitly supported capability set.
5. Closing a view detaches presentation. Process termination and provider conversation resume are explicit actions with separate outcomes.
6. The workbench uses custom Kairos views hosted in Dockview where rearrangement is useful. Drafts and sessions outlive panel moves and remounts.
7. CodeMirror 6 supplies occasional editing. A general language-server IDE or VS Code extension ecosystem is not a first-release requirement.
8. File reads and saves resolve against the owning workspace. Saves detect a changed disk revision before overwriting another writer.
9. Plans, instructions, and authored documents remain ordinary files. SQLite stores related operational metadata and durable semantic transitions.
10. The service coordinates mutations, retries, and receipts. UI clients and provider hooks do not become independent writers to canonical storage.
11. Git mutations use explicit arguments, ownership checks, and recoverable operations. Worktree assignment paths remain immutable.
12. Preview content has an isolated trust boundary. A dockable preview does not inherit privileged application IPC.
13. Native application prototypes run through their target toolchains and processes. Browser-rendered mockups use the unprivileged canvas preview surface.
14. Existing Focus Queue data and workflows migrate only through an explicit, fenced, rehearsed import tool with backups and validation; Kairos v1 tracks new work (clean break).
15. Scoped data storage is proactive, token-budgeted, accuracy-gated, and toggle-able with a default of on.
16. Usage analytics never record prompt contents and never block an agent launch or model request.
17. Remote access is disabled by default; enabling it requires device pairing and per-workspace authorization over a private transport.

## Reliability and performance requirements

- Native Windows operation must not depend on tmux or WSL for the core workflow.
- UI exit, coordinator failure, PTY host failure, provider conversation resume, and OS reboot have separately documented recovery guarantees (master plan section 5.1).
- Output queues, scrollback, file buffers, artifacts, and indexing have explicit resource limits.
- Performance measurements include the entire Kairos process tree and identify provider/tooling costs separately.
- Initial qualification covers representative 1-, 10-, and 30-session workloads with visible and hidden panels.
- Latency, memory, CPU, reconnect, retention, and packaging budgets name their hardware, workload, and measurement method (master plan section 5.2).
- Backup and restore, invalid records, incomplete external operations, and lost connections have executable verification scenarios.

## Initial exclusions and deferred capabilities

- A custom editor engine or a mandatory native-client rewrite; Monaco editor.
- General VS Code extension compatibility and a broad extension marketplace; LSP in v1.
- Autonomous recursive team scheduling, fleet compute, or multi-tenant hosting.
- Real-time multiuser coediting; a spatial graph as the source of truth (vision-summary items remain future scope).
- Automatic command replay after a process or machine failure.
- OS-level sandboxing of agent sessions (post-MVP); worktrees are never claimed as a security boundary.
- OS popout windows (first post-MVP addition after the four-panel move test passes).
- Full Claude Code, Kimi, Grok, and Copilot adapters (Codex is the only full v1 adapter; the generic PTY adapter covers the rest).

## Planning authority

The [project plan](plan.md) records the decision register including the user's ratified choices. The [technical design master plan](docs/technical-design-master-plan.md) specifies modules, pipelines, and MVP success criteria. [Archived evidence](docs/evidence/README.md) preserves prior reasoning with provenance and explicitly marked superseded proposals.
