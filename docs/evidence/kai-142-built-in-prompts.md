# KAI-142: Built-in agent prompts

Settings › Harness Configs now lists Kairos's build-owned prompts below Agent contracts. Each Open button expands a read-only document describing when the instructions run. Runtime fields stay as placeholders, and the catalog works without a selected project or a daemon request.

## Sources and availability

| Entries | Kairos source and behavior |
|---|---|
| Task placement, data extraction, live status | `packages/domain/src/builtin-agent-instructions.ts`, imported by both the running core agents and the reader. Routing is deterministic; the placement model names work and infers the role. |
| Development steward | Domain `development/steward.ts`; uses its current message builder with placeholder project data and an explicitly labelled example process. |
| Contract generator | Kairos-owned `packages/domain/contract-generator-prompt.md` and the compiled template guarded by a drift check. Generates project drafts, subject to sign-off. |
| Canvas feedback | Domain `canvas-feedback.ts`, also used by `kairos canvas await`. All four feedback branches are shown. No separate model call. |
| Seven planning entries | Kairos's bundled `development-guidelines/`; the prompt and full guideline use the same source as launch guideline pointers. Concept records owner prompts verbatim. |
| Kairos launch instructions | Domain `development/agent-rules.ts`: task/CLI context for every launch and additional orchestrator rules. Project contracts remain separate. |
| Queue chat, document editor/reader/creator fork, push review, daily classification/customer analysis, Claude editor system, Kimi profiles, Copilot instructions | Listed with explicit unavailability and the current Kairos workflow, where one exists. No inactive template is presented as a running prompt. |

The module guideline now uses `kairos development` rather than the Focus Queue command. The planning index describes the existing verbatim concept recorder and the Process view. Only Kairos-owned copies changed; inherited unchanged guidelines retain their original pins, and Kairos ports have explicit separate pins.

## Verification

- `pnpm exec tsc -b`, `pnpm run lint`, `pnpm run typecheck`: passed.
- Targeted catalog, guideline drift, settings, core-agent/activity/placement, and canvas tests on pinned Node: 67 passed, 0 failed.
- `pnpm run ci:fast`: passed in 32.7 seconds after the shared-message-builder fix (earlier passes: 35.1 and 51.5 seconds), thresholds and timeouts unchanged.
- `node apps/desktop/test/live/settings-prompts.mjs <screenshot>`: passed in isolated Chrome against the demo bridge. Checked all 24 entries; opening, switching, closing; placeholders; unavailable workflow; full concept/module guidelines; no editable controls or browser errors.

Raw logs, screenshot, independent review, and delivery commit are recorded in the task's `evidence/` and `agent-log.md`. The UI sanity run uses Chrome, not the installed WKWebView; its demo daemon does not implement Settings loading, so the screenshot carries that existing demo-only notice.
