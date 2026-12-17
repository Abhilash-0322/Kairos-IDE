# Google Gemini CLI Native Integration Plan and Evidence — KAI-218

Started 2026-12-14 (America/New_York) from origin/main `b1a8aeb5`; rebased onto `713c7607`. Status: **Gemini CLI 0.73.0 implemented and qualified against a local API stub. Antigravity CLI has its own record: [Antigravity plan and evidence](antigravity-native-integration-plan.md).**

Process: [Kairos Provider Integration Playbook](../provider-integration-playbook.md); earlier case: [Copilot](copilot-native-integration-plan.md). Task artifacts: `<Kairos support>/tasks/KAI-218/`. The qualification record is `evidence/google-cli-qualification-2026-12-14.md` (rows G1-G38 and A1-A8), with live screens in `evidence/live-2026-12-14/`.

## Scope and decisions

The maintainer's decisions (2026-12-14):
- Integrate both Google CLIs: **Gemini CLI first**, then **Antigravity CLI** (`agy`).
- Plan, then implement now. Installing both CLIs is allowed.
- The Kimi context gap found during the audit is a separate task (KAI-219).

Google stopped serving consumer accounts (free, AI Pro, Ultra) in Gemini CLI on 2026-06-18; Antigravity replaces it for them. Gemini CLI still serves Code Assist Standard and Enterprise, Vertex AI, and paid Gemini API keys. The maintainer's account is a consumer one. So Gemini CLI is qualified against a local stub of the Gemini API (`GOOGLE_GEMINI_BASE_URL`, a dummy key, a scratch HOME): no account and no traffic beyond 127.0.0.1. Antigravity will be qualified live after `agy login`.

## Design

| Concern | Gemini CLI 0.73.0 design | Evidence |
|---|---|---|
| Version gate | `gemini --version` must be exactly `0.73.0` on macOS. Any other version can't launch natively, and the notice says Gemini updates itself unless `general.enableAutoUpdate` is false | G27; manifest `gemini-macos-0.73.0.json` |
| Identity | A fresh launch passes `--session-id <uuid>`, a UUID derived from the Kairos session and epoch; resume passes only the recorded UUID with `-r`. The chat header's `sessionId` binds it | G9, G24; `geminiSessionIdFor` |
| Context | `<runtime_dir>/gemini/GEMINI.md`, outside the worktree, added with `--include-directories`. Gemini puts it in the first user turn (Tier 2 memory), and resume and compression refresh it, never duplicate it. The file name follows the effective `context.fileName` (system, then worktree, then user settings, read only); kairosd forwards absolute system-settings path overrides so Gemini reads the same files. Unknown names fall back to a notice | G3, G15-G16, G32 |
| Trust | `GEMINI_CLI_TRUST_WORKSPACE=true` per run, plus `GEMINI_CLI_TRUSTED_FOLDERS_PATH` pointing to a Kairos-owned file that trusts only the context folder. The user's settings and trusted-folders files are never read for trust or written. So a user `--include-directories` is refused while the context folder is passed: Gemini would stop at its trust dialog for that folder. `/directory add` in the session still works | G15-G16, G30, G35 |
| Hooks | None. A per-run hook needs root-owned system settings, the user's settings or a worktree file, and Kairos may write none of these | G6-G7 |
| Status | From the chat transcript. A user record means running; a real gemini reply without tool calls ends the turn; tool calls mean running; "Request cancelled." and `error` records end the turn; synthetic records, including the "Workspace Directories" list Gemini adds when a folder joins, are ignored. The process and screen heuristics are the fallbacks | G15, G17-G21 |
| Prompt capture | A transcript user record counts as human only when it is all text and `tmp/<slug>/logs.json` holds the same text for this session | G19, G25 |
| First prompt | `start_args ["-i", text]`. A text starting with "-" runs as `--prompt-interactive=<text>`; the desktop may send that form directly, and the adapter accepts both | G30; providers `gemini.test.mjs` |
| Delivery and readiness | Bracketed paste, a 400 ms gap, then Enter. The prompt is ready when the placeholder row `>   Type your message or @path/to/file` sits under the border with no "esc to cancel". Text and Enter in one write read as a paste and send nothing | G23, G33-G34 |
| Interrupt, idle exit, restart | Esc cancels a running turn. `/quit` exits 0 at idle. Ctrl-C at idle only arms an exit, so it is never used | G20, G22, G33 |
| Permissions | ask → `--approval-mode default`; acceptEdits → `auto_edit`; plan → `plan` (on by default); bypass → `yolo`. Approval waits can't be seen in the transcript; answers happen in the terminal | G17, G31, G37 |
| Analytics | Chat files under `~/.gemini/tmp/<slug>/chats/`. Input is `input + tool`; output is `output + thoughts`; `cached` is cache read; there is no cache write. Each message counts once by id. The context window is inferred | G29, G36 |
| Usage limits | Not in this change. Gemini CLI reads quota only through Code Assist `retrieveUserQuota` with a Google OAuth session and project, which can't be qualified here. KAI-203's Gemini meter slot goes to the Antigravity reader | G38 |
| Sign-in status | The desktop's `accounts.rs` reports which credential source an agent would see, without reading any of them: a key in the keychain, Gemini's `~/.gemini/.env`, an OAuth file or keychain item, then the encrypted store. Keys or Vertex settings that exist only as login-shell variables show as not signed in, with guidance, because agents start in a fresh environment. It never says "signed in" | desktop slice; review 2026-12-14 |

## Coverage matrix

Surfaces follow the playbook's table. "Follow-up" means a separate task with its own plan.

| Surface | State | Where |
|---|---|---|
| Adapter and manifest | Done | `packages/providers/src/{gemini,gemini-transcript}.ts`, `manifest/gemini-macos-0.73.0.json` |
| Discovery and registration | Done | daemon `launch/{gemini,pipeline,resolve-binary,runtime}.ts` |
| Workspace and capsule | Done (shared pipeline) | `launch/pipeline.ts` |
| Context and signed contracts | Done | the shared context selection and `withDevelopmentContract`, written to `GEMINI.md` |
| Instruction files | Done | domain `GEMINI_CONTEXT_FILE`, `GEMINI_CONTEXT_FOLDER` |
| Protocol and codecs | Done | KSP `permissions.gemini`; `UsageSessionRow.provider` gains `gemini` (and `copilot`, which KAI-148 missed) |
| CLI and documentation | Done | `apps/cli/src/{cli,bodies,schedule}.ts`, [usage-cli.md](../usage-cli.md) |
| Desktop launch and identity | Done | renderer `launch-options.ts`, `gemini-models.ts`, labels, icon, canvas column |
| Native accounts | Done (presence only) | `apps/desktop/src-tauri/src/accounts.rs` |
| Built-in prompt catalog | Done | domain `builtin-prompts.ts` `gemini-instructions` |
| Folder trust | Done | adapter spec (env + Kairos-owned trusted-folders file) |
| Permissions | Done | domain `agent-permissions.ts`, daemon `core-agents/settings.ts`, Settings › Permissions |
| Lifecycle and identity | Done (transcript) | daemon `ksp/{observations,status-drivers}.ts`, `launch/restart.ts` |
| Prompt capture | Done | transcript plus `logs.json` check |
| Scheduler | Done | domain `schedule/rules.ts`, daemon `schedule/{service,deliver}.ts` |
| Idle exit and restart | Done | daemon `launch/{idle-exit,restart}.ts` |
| Analytics and reports | Done | analytics `GeminiUsageReader`, `scanGeminiSessions`; daemon `usage-sessions.ts`, `reports/transcripts.ts` |
| Usage limits | Deferred to Antigravity | G38 |
| Internal Kairos model agents (placement, extraction, activity, contracts) and QChat | Follow-up | needs qualified tool-free one-shot calls |
| Antigravity CLI | Next, after `agy login` | A1-A8 |

## Acceptance criteria

The task's `plan.md` holds the ten criteria: context parity, exact identity, status and prompts, permissions, nothing written outside Kairos, the system-prompt file, surfaces, checks, Antigravity and docs. Each criterion cites its tests and the live rows above.

## Verification entry points

- `node --test test/gemini.test.mjs test/gemini-transcript.test.mjs test/manifest.test.mjs` in `packages/providers`
- `node --test test/launch-gemini.test.mjs test/schedule-delivery.test.mjs test/usage-sessions.test.mjs` in `services/kairosd` (build first)
- `node --test test/gemini.test.mjs` in `packages/analytics`; `node --test test/gemini-launch.test.mjs` in `apps/cli`
- `node --test test/gemini-surfaces.test.mjs` in `apps/desktop`; the desktop Rust `accounts` tests through `pnpm run heavy`
- Live, against the stub: build the adapter's spec, write its files and env, and drive the TUI in a pseudo-terminal, as in the qualification record's third pass

## Corrections

| Date | Finding | Change |
|---|---|---|
| 2026-12-14 | Gemini's plan mode is on by default (`planEnabled = params.plan ?? true`), not opt-in | Manifest note corrected; plan offered as a mode |
| 2026-12-14 | KAI-148 left `copilot` out of the analytics `UsageSessionRow.provider` enum | Added with `gemini` |
| 2026-12-14 | A valid KSP fixture can't hold a non-empty schema map: M4-C12 injects unknown keys into every map except `env` | The map case is tested in kairosd's usage-sessions test instead |
| 2026-12-14 | Independent review (task evidence `code-review-2026-12-14.md`): shell-only keys showed as found; a user `--include-directories` would stop at Gemini's trust dialog; system-settings overrides weren't forwarded; the folder-list record read as a prompt on restart; a relative `GEMINI_CLI_HOME` reached the usage scan | All five fixed in `5374c6a8`, with tests |
