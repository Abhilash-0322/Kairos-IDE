# GitHub Copilot Native Integration Plan and Evidence — KAI-148

Initial audit: 2026-12-04 (America/New_York), baseline `159ee9e902744ba99f528eea5c09706ff90e70f8`. Implementation authorized 2026-12-07, starting from `f311af8f`. Status: **implementation in progress; installation and full acceptance not yet verified**.

Process: [Kairos Provider Integration Playbook](../provider-integration-playbook.md). Task artifacts: `<Kairos support>/tasks/KAI-148/`. Project resources: `<Kairos support>/projects/01a2388d-95a7-773e-b8b4-18ca1e29aa47/`.

## Objective and constraint

Deliver Copilot across managed sessions/worktrees, context and signed contracts, lifecycle, permissions, scheduling, accounts, settings, analytics and internal model agents. Preserve the reusable onboarding process and append every user correction or discovered missed connection.

The initial development instruction restricted the first pass to planning. On 2026-12-07 the owner explicitly directed finishing the full integration and a drain/install now or as soon as possible. KAI-148 is now linked to the implementation build step through the managed development command, without changing the project-wide phase. Fresh managed implementation agents receive the updated task phase. Prepare and verify the replacement before any authorized drain. The overall task remains open until runtime and installed evidence meet the criteria below.

A clarification asked whether scope is local CLI, GitHub cloud coding agent, or both. No answer was available at drafting time. **Provisional scope: local GitHub Copilot CLI on macOS**, using Kairos's existing managed terminal model. Cloud jobs require a separate design for job identity, remote authentication, event ingestion and artifact retrieval. “Cloud codecs” was not treated as a precise product name: Claude Code, Codex, codecs and cloud boundaries were all included in the audit.

## Local findings

Read-only commands inspected: `command -v copilot`, `copilot --version`, `copilot --help`, `copilot help hooks`, `copilot help environment`, `copilot help config`, `copilot help sessions`, `copilot login --help`, `copilot sessions --help`, and `copilot instruction --help`. Help reads do not prove model access or runtime behavior.

| Finding | Source | Implication / confidence |
|---|---|---|
| `/opt/homebrew/bin/copilot`, GitHub Copilot CLI 1.0.121 | Local discovery/version, exit 0 | Installation observed; entitlement/sign-in not checked |
| `-i` starts interactive prompt; `-p` exits after completion | Installed help | Qualify `-i` for terminal launch, `-p` for internal one-shot calls |
| `--session-id` accepts a new UUID or existing session; resume accepts IDs, names and prefixes | Installed help/sessions topic | Allocate fresh UUID; resume exact recorded ID only; test collisions and workspace isolation |
| `COPILOT_CUSTOM_INSTRUCTIONS_DIRS` adds instruction search directories | Installed environment topic | Candidate context channel; actual discovery, precedence and model consumption unverified |
| Hooks receive session/event/subagent identity | Installed hooks topic | Candidate status and prompt capture; firing/order/authentication need experiments |
| Personal/repository/plugin and inline hooks exist, including cross-tool settings | Installed hooks topic and [GitHub hook reference](https://docs.github.com/en/copilot/reference/hooks-reference) | Need owned per-launch injection without waking unrelated hooks |
| `--allow-all-tools`, `--allow-all`, `--assisted-approval`, `--sandbox` exist | Installed help | Flag names alone do not prove Kairos permission semantics |
| Resume retains allow-all; defaults apply to new sessions | Installed sessions/config topics | Omission of allow flags does not prove ask on resume |
| Model and reasoning-effort options exist | Installed help | Qualify combinations; do not copy another provider's catalog |
| OAuth login is provider-owned; this help does not show a login-status subcommand | Installed login help | Do not invent `copilot login status` or equate GitHub CLI login with Copilot entitlement |
| Session data is local provider-owned state | Installed sessions topic | Exact bound transcript schema and usage semantics still require qualification |
| ACP and remote connection options exist | Installed help | Presence does not authorize replacing Kairos's terminal architecture |

Primary vendor sources checked: [CLI command reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference), [hooks reference](https://docs.github.com/en/copilot/reference/hooks-reference), and [using CLI hooks](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/use-hooks). These pages move; qualify behavior against the installed version before marking a manifest field verified.

## Proposed architecture and open experiments

Add a pure `copilot` adapter and macOS version-scoped manifest in `packages/providers`, with a binding in `services/kairosd/src/launch`. Preserve the journaled launch pipeline, managed workspace and separate hook/report tokens. A fresh launch uses a generated conversation UUID and interactive initial prompt; resume/relaunch exclude start-only arguments.

Reuse the context selector and `withDevelopmentContract`. Qualify a generated instruction directory outside the checkout through Copilot's extra-instructions variable. An AGENTS.md in that directory is a candidate to test, not an established capability. Verify engineering/orchestrator roles, scoped facts, task/CLI brief, development phase, unsigned/revoked contracts, spaces in paths, repository instruction coexistence and concurrent agents.

Hook ownership remains an implementation design question. The audit has not established a supported per-launch external hook-file option. Do not write the user's shared personal settings or agent-editable repository hook files as a shortcut. Experiment with supported configuration isolation and existing credential access without copying secrets. If the viable mechanism departs from Kairos ownership/token rules, raise attention before implementation and update the approved design. Preserve user hook choices.

Normalize status only from verified hooks or read-only transcripts with source and expiry. Turn end is not task completion. Isolate parent/subagent events. Route only the permitted typed-prompt field into existing capture, with deduplication and settings gates; keep text out of general observations/analytics.

Qualify permissions on new and resumed sessions whose saved settings are elevated. Distinguish tool approval, filesystem/network access and sandboxing. Reject conflicting user options. Never label a fallback “Always ask” while the provider could retain allow-all.

Qualify tool-free noninteractive calls and structured parsing before offering Copilot to placement, extraction, activity, contract generation or the development steward. A prompt asking for JSON is not tool isolation. Preserve existing default providers.

## Work packages and dependencies

| Package | Deliverable / area | Consumes |
|---|---|---|
| Capability experiments | Sanitized evidence for context, hooks, permissions, auth, output and usage | Implementation phase and usable account for live model calls |
| Options and protocol | Provider ID/options contract, necessary schemas/fixtures/generated clients | Qualified capabilities |
| Adapter and daemon | Manifest, binding, normalization, transcript reader and exact resume | Qualified context/hook mechanism and options contract |
| UI, CLI and accounts | Launch/model/effort/permission controls, sign-in, commands and labels | Options contract and qualified account probe |
| Core agents and analytics | Tool-free runner, structured consumers, accounting/report support | Qualified noninteractive output and usage semantics |
| Capture, scheduling and remote | Prompt/activity wiring, exact delivery and shared rendering | Runtime event/readiness contract and options |
| Integration and delivery | Focused/quick/live results, independent review, merged commit, installed sanity | Integrated code from the preceding packages |

Run independent packages together once their named inputs exist. Give shared settings/schema files one owner with explicit handoffs. Row order is not an additional dependency.

## Full-integration acceptance criteria

All criteria require final integrated and installed evidence. The progress table below separates delivered source, native experiments, and outstanding acceptance.

1. Desktop/CLI/advanced launch/scheduler can select Copilot; native onboarding truthfully handles missing binary, signed-out and error states.
2. Managed launch binds the correct agent/worktree/conversation, executes the first prompt once, and resumes exactly that conversation without prompt replay or cross-agent identity.
3. Scoped facts, signed role contracts, phase, task/CLI identity and plan pointers reach the agent while preserving repo instructions and excluding unsigned/revoked contracts.
4. Ask/auto/bypass behave as labeled for fresh and resumed sessions, including elevated saved defaults; unsupported versions and flags degrade or refuse truthfully.
5. Working/question/approval/turn-end/failure/stale states have verified provenance; token/epoch and parent/subagent tests pass; exit alone never completes a task.
6. Initial and typed prompt capture, storage and activity operate exactly once under existing overrides; no secrets or prompt text enter analytics.
7. Scheduled launch and exact-session resume work with the app closed, preserving deadlines, writer leases and ambiguous-delivery rules.
8. All internal model-agent structured consumers accept Copilot selection and handle parsing/refusal/auth failures; existing defaults stay intact.
9. Usage/reports attribute provider/model/session correctly, reconcile without double counting and label unavailable metrics honestly.
10. Terminal restore/resize, desktop/remote/mobile controls, restart/recovery and cleanup pass relevant workflows.
11. Focused automated checks, direct quick CI and installed live sanity have evidence tied to commits; another reviewer verifies criteria before closure.
12. Playbook, provider evidence and links are project-wide resources; every later correction is appended and republished.

For each record: command, output/exit, fixture or live, source commit, installed commit where applicable, reviewer and limitation.

## Implementation evidence in progress — 2026-12-07

| Area | Evidence so far | Still required |
|---|---|---|
| UI, protocol and native accounts | Initial commit `4bf41455`; 114 selected JS checks, 11 native account tests plus installed version probe. `533ba5d6` replaces the version-only probe: the status script reports which Copilot credential source exists (token variable, `copilot login` keychain item, GitHub CLI login) or none, so onboarding shows signed in, signed out, failed or not installed; a credential is not reported as a Copilot plan. After review: classic `ghp_` tokens are skipped as Copilot does, and a `copilot login` account is found in `config.json` `loggedInUsers` even when its token is stored in that file | Follow-ups `a7aed2c6` and `d40453c2` complete; installed UI/workflow check pending |
| Folder trust | Live probe of 1.0.121 in an untrusted repository: interactive launch stops at "Do you trust the files in this folder?"; `--trust-folder` exits 1 (prompt mode only); `--allow-all` and `--add-dir` still ask; `COPILOT_ALLOW_ALL=true` starts without the question; a subfolder of a trusted folder is trusted. `299b3c60`: Allow all sets `COPILOT_ALLOW_ALL=true` for the run (unsaved, like Codex/Kimi per-run trust); the configured default keeps Copilot's own question and the launch shows a notice when the worktree is outside Copilot's saved `trustedFolders` (read only) | Configured-default launches in an untrusted repository still need one answer in the terminal; trusting the repository folder once covers its later worktrees |
| Built-in prompts | Settings › Harness Configs listed Copilot instructions as unavailable. `533ba5d6` shows the launch file, the tool-free structured prompt and the QChat tool rules from the constants kairosd sends; sent bytes unchanged | Installed Settings check pending |
| Model catalog | Authenticated installed SDK advertised 30 models and per-model effort choices; one synthetic `gpt-6-luna` / `low` call succeeded | Account policy can change; unsupported selections must fail truthfully |
| Core model agents and usage | Initial commit `c80804b0`; 112 focused checks; combined UI/core TypeScript build exited 0; `core-full-live-sanity.json` proves both chat modes changed a synthetic task | Final security fixes and combined checks; actual native placement, extraction, activity, steward, generation and action-capable QChat now pass in a disposable daemon |
| Native launch/context/resume | Authenticated managed experiments consumed `kairos.instructions.md`, consumed a second typed prompt once, restored the exact UUID without first-prompt replay, and retained native saved Allow all | Runtime `d097f001` integrated; current native prompt readiness and common home fixes in `72f32917`; installed sanity pending |
| Permissions | Real interactive launch rejects Assisted approval; version-only parsing was misleading | Native catalog/manifest/schema now offer configured default and Allow all and reject auto before spawn; headless QChat Assisted is separately qualified |
| Lifecycle/capture | Native journal schema qualified; intermediate assistant turn-end after tool requests is not idle; lineage field `parentAgentTaskId` is not by itself a child marker | Integrated sink and path/identity guards pass; live question/approval/child isolation verified. Installed recovery remains pending |
| Review and delivery | Independent code/security review accepted combined `5b2f798c`; all blocking findings closed. Canonical still `f311af8f`; reviewed replacement/drain scripts unactivated | Combined quick CI queued/running; canonical remote equality, package verification, actual drain/install and recovery remain required |

Task evidence includes `lane-*-progress.md`, `lane-*-result.md`, `implementation-coordination.md`, `root-auth-path-probe.json`, `surfaces/native-model-catalog.json`, `surfaces/native-live-choice.json`, and runtime probe artifacts. Historical auth failures are superseded by the successful vetted-PATH experiment; they do not justify asking the user to reconnect credentials. Initial core QChat was tool-free; the follow-up actual service now proves assistant title edits and orchestrator status edits through the owned MCP gateway. Final safety review and installation remain required.

## Verification entry points and remaining gaps

Extend adapter/permissions tests; daemon launch-contract/role/context/start-args/environment/permissions/pipeline/lifecycle tests; CLI provider-lifecycle workflow; KSP fixtures; scheduler delivery; core-agent and capture tests; analytics seam tests; desktop launch/account/settings tests; terminal conformance. Read current runners/build requirements before running test files.

Existing `services/kairosd/test/sanity-core-agents.mjs`, `sanity-claude-status.mjs` and `sanity-claude-installed.mjs` are patterns for new Copilot workflow checks, not evidence for Copilot. Use synthetic prompts and scoped identities; do not mine unrelated personal transcripts.

No live model call, entitlement check, hook execution, parser implementation, cloud job, app installation or runtime sanity was performed in the initial planning pass. The implementation target is now the native local CLI, consistent with the requested application installation. A separate GitHub cloud-job backend remains outside this local runtime design. Full integration is not complete until the criteria above have evidence.

The audit found independent provider gates in Rust accounts, internal model settings, renderer settings copies, CLI first-prompt handling, scheduler provider/readiness rules and usage classification. These are explicit playbook rows. Append future user corrections here and to the playbook with cause, changed connection, evidence and commit; do not recast proposed fixes as completed ones.
