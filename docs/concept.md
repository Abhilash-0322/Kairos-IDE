# Kairos concept declaration

**Status:** draft 2026-11-10 (KAI-016). Reconstructed from ratified planning documents; it records no new decision.
**Authority:** the [master plan](technical-design-master-plan.md) wins any conflict. This file states the idea and the functional criteria that the later documents refine.

- **What:** the one-page statement of what Kairos is, who it serves, and which capabilities make it useful.
- **Why:** every later planning document (research, design, PRD, modules, development plan) traces back to these functional criteria.
- **How:** drawn from the [PRD](../prd.md), the maintainer's decisions in [`plan.md`](../plan.md), and the original vision; the clarifying questions below record where each answer came from.

## Main idea

Kairos is one desktop workbench where a single operator runs, watches, and steers many coding agents without losing state when a window closes.

It grows from Focus Queue, the operator's current macOS queue, and gives each agent its own task, worktree, and terminal. Agents run under a background service, so the UI can quit or crash while they keep working. Every status shows its source and age, and "done" needs evidence. The interface stays close to Focus Queue, adding agent panes, a file tree, occasional editing, plan viewing, and prototype previews in a rearrangeable workbench. It is not a general IDE.

## Problem

- **State is scattered.** Agents, conversations, terminal processes, worktrees, documents, and validation evidence live across several tools ([PRD](../prd.md)).
- **Recovery costs time.** The operator loses time finding the right session, judging its status, and recovering work after a view or app closes.
- **Status is guessed.** Focus Queue logged seven guessed-status bug tickets (FOC-007/025/038/044/050/053/065, cited in [master plan](technical-design-master-plan.md) §2.1 rule 5), so terminal text cannot be trusted as a status source.
- **Cost is invisible.** Token spend and latency stay hidden unless someone collects transcripts by hand.
- **The current stack does not travel.** Focus Queue depends on tmux, which native Windows lacks, and its 60-second polling costs 11-13% idle CPU.

## User and context

- **One operator** supervises several agents in parallel and reads their output cold, under time pressure.
- **Current tools:** Focus Queue plus tmux, with Codex, Claude Code, and Kimi CLIs. Session records on 2026-11-05: 183 Codex, 57 Claude, 1 Kimi.
- **Reference machine:** Mac16,8 (M4 Pro, 12 cores, 24 GB). Windows 11 x64 and Ubuntu 24.04/26.04 x64 must work before public launch.

## Functional criteria

Each criterion is a capability the operator can observe. IDs are stable; the [PRD](../prd.md) and [master plan](technical-design-master-plan.md) refine them into requirements and gates.

| ID | The operator can | Observable acceptance | Refined in |
|---|---|---|---|
| FC1 | Inspect work across projects, tasks, agents, and workspaces | Stable identities and ordering; unknown and stale states shown as such | [PRD "Inspect work"](../prd.md); [B4](technical-design-master-plan.md), [F3](technical-design-master-plan.md) |
| FC2 | Open, attach to, stop, or explicitly resume an agent | Native process control; an ambiguous identity never starts a duplicate agent | [PRD "Control a session"](../prd.md); [B4](technical-design-master-plan.md), [B8](technical-design-master-plan.md) |
| FC3 | Close or restart the UI while agents keep running | Agents continue; terminals reattach with the same screen | [PRD "Recover the UI"](../prd.md); [B8](technical-design-master-plan.md), [F1](technical-design-master-plan.md) |
| FC4 | Arrange a terminal, plan, file, and preview side by side | Dock, resize, hide, and restore without losing content | [PRD "Arrange a workspace"](../prd.md); [F1](technical-design-master-plan.md) |
| FC5 | Browse and read files in the agent's own workspace | Correct workspace paths; external changes detected; large files bounded | [PRD "Inspect files"](../prd.md); [M17](technical-design-master-plan.md) |
| FC6 | Make small edits to source, config, or Markdown | Undo, draft recovery, and explicit handling of disk conflicts | [PRD "Edit occasionally"](../prd.md); [M17](technical-design-master-plan.md) |
| FC7 | Read plans and evidence linked to a task | Authored files stay files; rendering is readable; resource identity is exact | [PRD "Read plans and evidence"](../prd.md); [B2](technical-design-master-plan.md), [B3](technical-design-master-plan.md) |
| FC8 | See an agent's UI mockup and send changes back | Unprivileged preview; structured JSON hand-back to the agent | [PRD "Prototype UI"](../prd.md); [F4](technical-design-master-plan.md) |
| FC9 | Review an agent's changes against its evidence | Git facts and evidence separate claimed from verified outcomes | [PRD "Review changes"](../prd.md); [F2](technical-design-master-plan.md) |
| FC10 | Carry durable facts between agents automatically | User, project, and task facts placed correctly and injected within a token budget | [B1](technical-design-master-plan.md), [B2](technical-design-master-plan.md) |
| FC11 | Get told when an agent finishes or stalls | One notification per event on the channels the operator chose; focus never stolen | [F2](technical-design-master-plan.md) |
| FC12 | Measure token use, performance, and latency | Reports name their hardware, method, and workload | [PRD "Measure the product"](../prd.md); [R1-R4](technical-design-master-plan.md) |
| FC13 | Reach a running Kairos from another device | Off by default; pairing and per-workspace authorization required | [B5](technical-design-master-plan.md) |

## Scope boundaries

- **In v1:** FC1 to FC13 on macOS first, with Windows and Linux validated before public launch.
- **Out of v1:** a general LSP IDE, VS Code extensions, Monaco, OS-level agent sandboxing, and OS popout windows. Also out: multiuser coediting, fleet scheduling, autonomous team orchestration, and automatic command replay, which never ships.
- **Later:** more provider adapters (Claude Code, Kimi, Grok, Copilot), OS popouts, per-session sandboxing, a mobile companion, and the spatial agent map from the original vision.

## Constraints and principles

**Constraints (decided by the maintainer):**

- Release-blocking platforms are macOS 15+ arm64, Windows 11 x64, and Ubuntu 24.04/26.04 x64. Phases 0 to 5 gate on macOS; Windows and Linux wait for the pre-launch Phase P (2026-11-06).
- Native Windows runs the core workflow without tmux or WSL.
- Kairos v1 tracks new work only; Focus Queue data moves through a separate, explicit import tool (clean break).
- Codex is the only full provider adapter in v1; a generic PTY adapter covers other CLIs.
- Numeric limits are targets to measure, not product caps (2026-11-06).
- Purchases and subscriptions need separate approval before they count as approved.

**Principles:**

1. **Agents outlive the UI.** Closing a view detaches it; it never kills a process.
2. **Evidence before "done".** Hooks outrank transcripts, which outrank process liveness, which outranks terminal text.
3. **Unknown stays unknown.** Every status shows its source and age.
4. **Files stay files.** Plans and documents are ordinary Markdown on disk; the database indexes them.
5. **One writer.** A single service owns canonical state; clients send commands.
6. **Familiar first.** The default layout feels like Focus Queue; rearranging is optional.

## Success signals

- The operator quits Kairos mid-task, reopens it, and finds the same agents running with the same terminal screens.
- No status in the UI claims completion without linked evidence.
- The operator stops opening Focus Queue and tmux for new work.
- Phase gates pass on Mac16,8 with measured numbers, per the [development plan](development-plan-outline.md).

## Clarifying questions

Answered questions cite where the answer was recorded. Open questions name who decides.

| # | Question | Answer | Source |
|---|---|---|---|
| Q1 | Who is the user? | One operator managing many agents | [PRD](../prd.md) |
| Q2 | Which platforms block release? | Tiered: macOS 15+ arm64, Windows 11 x64, Ubuntu 24.04/26.04 x64 | The maintainer, [`plan.md`](../plan.md) Desktop row |
| Q3 | How much editing does v1 need? | Occasional edits with CodeMirror 6; no LSP | The maintainer, `plan.md` Editing row; FOC-079 scope note |
| Q4 | Must agents survive a UI or coordinator crash? | Yes: a small PTY host owns agents apart from the coordinator | The maintainer, `plan.md` Session engine row (D) |
| Q5 | Does Kairos adopt Focus Queue's existing sessions? | No: clean break, with a separate import tool | The maintainer, `plan.md` Git row (A) |
| Q6 | Which agent providers come first? | Codex as the only full adapter; generic PTY adapter for the rest | The maintainer, `plan.md` Agents row |
| Q7 | When are Windows and Linux tested? | Pre-launch Phase P, no date set | The maintainer, 2026-11-06 (KAI-003) |
| Q8 | Are token and hardware numbers hard caps? | No: targets for experiment, re-baselined with evidence | The maintainer, 2026-11-06 (KAI-012 form Q7) |
| Q9 | Who uses Kairos at public launch, and under what license and distribution? | **Open.** No Kairos document records it. | The maintainer |
| Q10 | Should the database own generated (non-authored) context files? | **Open.** Disk wins for authored files today. | [M6](technical-design-master-plan.md) module document; reconciliation drill |

## Sources

- [PRD](../prd.md) and [project plan](../plan.md) (2026-11-05 consolidation).
- [Master plan](technical-design-master-plan.md) §1 (MVP contract) and §1.2 (non-goals).
- Original vision (2026-07, inspiration only).
- [Research compendium](research.md) for the evidence behind each answer.
