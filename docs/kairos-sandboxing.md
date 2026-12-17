# Kairos sandboxing

Kairos sandboxing is a separate feature from provider permissions. It is planned; Kairos does not currently add an operating-system sandbox to agent sessions. The technical design master plan's B7 (agent workspace isolation) and M9 (workspace and Git service) keep that enforcement after MVP. Worktrees isolate source changes and do not confine commands, network access, or credentials.

Settings → Agent Configs presents provider permissions and Kairos sandboxing in separate cards. New Task and New Agent use the same provider permission picker and show Kairos sandboxing separately as unavailable. There is no Kairos sandbox enable switch, saved setting, or launch argument until enforcement exists.

## Provider permissions

Provider controls configure the selected provider's own CLI. A task's explicit permission selection overrides that provider's Settings default for the launch; leaving it at Default follows Settings. Changing provider permissions does not turn on Kairos sandboxing.

| Provider | Built-in choices and behavior |
| --- | --- |
| Claude Code | Manual asks for actions that need approval; Accept edits automatically approves edits; Plan explores before changes; Auto reviews actions using background checks; Don't ask denies tools that need approval; Dangerously skip permissions bypasses Claude permission checks. Existing rules and organization policy still apply. |
| Kimi | Always Ask is the usual CLI default; Kimi's own configured default may override it when Kairos adds no permission flag. Ask When Needed uses `--yolo`; Never Ask uses `--auto`. The latter still waits for plan review in Plan mode. |
| Codex | Approval policy (`on-request` or `never`) and Codex's sandbox (`read-only`, `workspace-write`, or `danger-full-access`) are distinct provider controls. Never asking does not remove the sandbox. Full access combines no sandbox with no approval prompts. |

Legacy stored `ask`, `auto`, and `bypass` values keep their existing launch behavior. Labels belong to each provider, and newly offered choices must be checked against that provider and verified version. An unverified capability must never silently select a broader permission mode.

The provider implementation is owned by KAI-139. KAI-147 adds the separate Kairos feature surface and reviews the combined behavior.

## Boundary for the future feature

Actual Kairos sandboxing needs a separately approved implementation scope. Its file, network, and process restrictions must be enforced independently of provider approval prompts. A provider bypass choice must not disable Kairos enforcement. Unsupported or failed enforcement must be reported truthfully before launch, with no enabled-looking control that merely changes a label or prompt.

Kairos settings and per-launch overrides must have their own schema, separate from provider `permissions` values. Validation must cover allowed and blocked operations, provider bypass inside the Kairos boundary, restart/resume behavior, and platform/version support before the feature can be marked available.

## Sources

Checked 2026-12-04 against [Claude permission modes](https://code.claude.com/docs/en/permissions), [Kimi interaction and permission modes](https://www.kimi.com/code/docs/en/kimi-code-cli/guides/interaction.html), [Kimi CLI flags](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-command.html), and [Codex sandbox and approvals](https://learn.chatgpt.com/docs/sandboxing), plus installed Claude and Codex CLI help. The [master plan](technical-design-master-plan.md) remains the authority for Kairos enforcement scope.
