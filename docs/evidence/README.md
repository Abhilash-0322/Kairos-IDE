# Kairos evidence index

**Current authority (2026-11-05 consolidation, KAI-002):**

| Document | Role |
|---|---|
| [Technical design master plan](../technical-design-master-plan.md) | Master reference: modules M1-M20, pipelines P1-P12, MVP success criteria, phases, decision register. Wins any conflict. |
| [Project plan](../../plan.md) | Decision register with the maintainer's ratified choices; sequencing authority. |
| [Product requirements](../../prd.md) | Product scope, MVP functionality summary, acceptance intent. |

## Provider onboarding

[Kairos Provider Integration Playbook](../provider-integration-playbook.md) and [GitHub Copilot Native Integration Plan and Evidence](copilot-native-integration-plan.md) (KAI-148, 2026-12-04) cover the integration checklist, source audit and correction process. These are planning artifacts; Copilot implementation and live qualification remain open.

## Archive

The eleven planning sources that fed the consolidation are kept privately and are not published here. They explain *why* decisions were made but no longer define *what* the design is. The table records what each one contributed.

| Archived document | Disposition in the consolidation |
|---|---|
| fq-stack-and-storage-decision.md (FOC-079, 2026-10-27) | Adopted as the architecture blueprint |
| fq-dockview-scope.md (FOC-079) | Adopted for the workbench module |
| fq-plan-cross-analysis.md (FOC-079) | Rationale preserved |
| fq-cross-platform-draft-2.md (FOC-069) | Comparison input; raw-stream-only protocol rejected as incoherent with snapshot recovery |
| ecc-ide-architecture-decisions.md (2026-07) | Invariants adopted (Git CLI authority, worktree identity, one writer, Tailscale-as-transport); Rust/GPUI scope not adopted |
| ecc-ide-technical-design.md (2026-07) | Module patterns adapted to the Electron/TypeScript scope |
| ecc-terminal-infrastructure-comparison.md (2026-07) | Contracts borrowed (hooks-first status, writer leases, session survival) |
| ecc-ide-product-boundaries.md (2026-07) | Boundary language adapted |
| ecc-ide-risk-register.md (2026-07) | Applicable risks carried into the master plan's open-decisions section |
| original-ide-vision-summary.md (2026-07) | Inspiration; spatial and multi-device items recorded as future scope |

**Shell change (the maintainer, 2026-11-23, KAI-073).** Tauri 2 replaced Electron as the desktop shell. The dispositions above record the 2026-11-05 consolidation. FOC-079's Electron shell choice is superseded; its other choices stand. GPUI stays out of v1 and may return later as a second native client.

No application implementation, platform benchmark, terminal snapshot conformance test, or storage migration has been performed. Performance figures anywhere in these documents are budgets and gates, not measurements.
