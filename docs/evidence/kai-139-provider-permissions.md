# KAI-139 — Provider permission defaults

## Result and scope

Kimi Code had updated to 2.9.0, outside the reviewed ranges (`>=2.7.2 <2.8.0` and `>=2.8.1 <2.9.0`). The probe selected an unknown entry, so the adapter omitted Settings permission flags. A separate 2.9 entry now verifies them; unreviewed versions such as 2.10.0 still fall back with a notice. The 2.8 entry stays intact.

One shared catalog supplies Settings, New Task, New Agent, and backend validation. Existing saved `ask`, `auto`, and `bypass` values retain their behavior. Claude adds `acceptEdits`, `plan`, and `dontAsk`; Codex and Kimi reject those Claude-specific values before launch.

KAI-147 subsequently refreshed the Codex label to Full access and clarified the inherited Kimi default; launch behavior is unchanged.

## Research (2026-12-04)

Primary sources: installed CLI help plus [Claude permission modes](https://code.claude.com/docs/en/permission-modes) and [Kimi command reference](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-command.html). Installed versions: Claude 2.1.337, Codex 0.165.0, Kimi 2.9.0.

| Provider | UI choice | Stored value | Launch flags |
| --- | --- | --- | --- |
| Claude | Manual | ask | `--permission-mode manual` |
| Claude | Accept edits | acceptEdits | `--permission-mode acceptEdits` |
| Claude | Plan | plan | `--permission-mode plan` |
| Claude | Auto | auto | `--permission-mode auto` |
| Claude | Don't ask (deny unapproved tools) | dontAsk | `--permission-mode dontAsk` |
| Claude | Dangerously skip permissions | bypass | `--dangerously-skip-permissions` |
| Codex | Ask when needed (sandboxed) | ask | `-s workspace-write -a on-request` |
| Codex | Never ask (sandboxed) | auto | `-s workspace-write -a never` |
| Codex | Full access | bypass | `-s danger-full-access -a never` |
| Kimi | CLI default (usually Always Ask) | ask | No permission flag |
| Kimi | Ask When Needed | auto | `--yolo` |
| Kimi | Never Ask | bypass | `--auto` |

Codex's installed help lists only `on-request` and `never`; it does not expose an always-ask policy. Claude's Auto availability depends on the model, account, and managed policy. The help explains that Claude may fall back to Manual, without maintaining a speculative model allowlist in Kairos.

Kimi exposes no explicit Always Ask flag. Its installed bootstrap uses `config.defaultPermissionMode ?? "manual"` when neither `--yolo` nor `--auto` is set. The UI qualifies this choice as the CLI default and explains that Kimi's own configuration can change it. Kairos never rewrites the user's provider configuration. Kimi Never Ask still waits for plan review in Plan mode.

## Kimi 2.9 wire compatibility

The installed binary SHA256 is `48e4904da7c3ca18dc58851312982dd8743b782b83c9bb5b8e4f4327c3aa2030`. Its embedded JavaScript was inspected read-only: `AGENT_WIRE_RECORD_KEY`, `createWireMetadataRecord`, `agentScopeOf`, `createSessionId`, session-index classification, `InteractionRequestEvent`, `InteractionResolvedEvent`, `ContextAppendLoopEvent`, and `TurnEnded`.

The bundle retains wire protocol 1.5, the indexed session directory, `agents/main/wire.jsonl`, and the field shapes consumed by `kimi-wire.ts`. The new entry marks these facts verified-source. Regression coverage checks running, approval, questions, user tools, interaction resolution, and all four turn-end reasons. It preserves the existing interpretation: `turn.ended.blocked` waits for input; `turn.ended.failed` is blocked. No new wire latency or live model-conversation claim is made.

## Verification

Success criteria: provider-specific options render in both Settings and launch sheets; each saved default reaches the managed launch's exact flags; Kimi 2.9 is reviewed without accepting unknown future versions; all available checks pass, with restricted checks reported explicitly.

- `pnpm --config.verify-deps-before-run=false exec tsc -b`: exit 0.
- `pnpm --config.verify-deps-before-run=false run typecheck`: exit 0.
- `pnpm --config.verify-deps-before-run=false run lint`: exit 0, no warnings.
- `pnpm --config.verify-deps-before-run=false --filter @kairos/desktop run build:renderer`: exit 0. Existing bundle-size warning remains.
- `node services/kairosd/test/sanity-provider-permissions.mjs`: all 12 cases pass against the installed binaries (Claude 6, Codex 3, Kimi 3). This uses real Settings persistence, actual provider bindings and probes, managed Git worktrees, and the launch pipeline. A recording host captures the resolved spawn, then invokes that exact argv with `--help` to validate the installed parser. It does not run a model conversation or an interactive approval dialog.
- Focused regression command below: **59 passed, 0 failed, 0 skipped**. After fast-forwarding the writable delivery clone to reviewed main `5becef7e`, the same tests plus `services/kairosd/test/schedule-delivery.test.mjs` passed **78/78, 0 skipped**; TypeScript build, typecheck, lint, and all 12 installed-parser cases passed there too.
- Broader provider-suite attempt: **116 passed, 12 failed, 0 skipped**. Every failure reported `listen EPERM` on a local Unix socket in the sandbox. These were the existing scripted Codex launch harness (1), hook capture/client tests (10), and real generic PTY harness (1).
- `git diff --check`: exit 0.

```sh
node --test packages/providers/test/permissions.test.mjs packages/providers/test/kimi.test.mjs packages/providers/test/kimi-wire.test.mjs packages/providers/test/manifest.test.mjs apps/desktop/test/launch-options.test.mjs apps/desktop/test/settings-shell.test.mjs services/kairosd/test/launch-permissions.test.mjs services/kairosd/test/launch-kimi-binding.test.mjs services/kairosd/test/provider-permissions.test.mjs
```

Quick CI was launched directly at 2026-12-04 21:28:17 UTC with an expected end before 22:28:17 UTC, retaining its existing 60-minute cap. It selected the affected workspaces and invoked the shared heavy guard, then stopped before checks:

```text
taskpolicy: setpriority(): Operation not permitted
[ELIFECYCLE] Command failed with exit code 70.
```

No gates, thresholds, timeouts, or tests were weakened or skipped. Example raw broader-suite failure:

```text
startup.failed, exit 70: listen EPERM: operation not permitted .../run/ksp.sock
```

## Delivery limits

The canonical checkout was clean at `5becef7e6e8ab0ae36320b985e8809ecdd160574`. Its one new commit since this agent's starting point was reviewed: KAI-128 changes Kimi scheduled delivery readiness and touches documentation; it does not change permission mapping. Preserve that ancestry during integration.

This managed session cannot write its worktree's Git metadata (`index.lock`: Operation not permitted), bind local sockets, update canonical main, or replace the shared application. A standalone commit/bundle can be prepared in a writable temporary clone. Integration, independent review, and installation remain delivery steps; the installed app is unchanged. The maintainer subsequently directed skipping CI for this installation; see the status-recovery follow-up.
