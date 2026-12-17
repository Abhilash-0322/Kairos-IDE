// KAI-110 lane 1: DevelopmentModuleStatus derivation and `applying`, ported from Focus Queue's
// DevelopmentProcess.swift. Human choices persist; untouched modules derive progress from their
// flags and linked work. Earlier choices undo completion. Browser-safe.
import type { DevelopmentModule, DevelopmentModuleStatus } from "./model.js";

/** The single colored status the Process tab shows for a module. */
export function moduleStatus(module: DevelopmentModule, hasOpenLinkedWork: boolean): DevelopmentModuleStatus {
  if (module.selectedStatus !== undefined) return module.selectedStatus;
  if (module.criteriaAccepted) return "criteriaAccepted";
  if (module.qaAccepted) return "qaVerified";
  if (module.implemented) return "implemented";
  return hasOpenLinkedWork ? "inProgress" : "planned";
}

/** Records a human choice. Earlier states clear later flags; criteria review never fabricates implementation or QA. */
export function applyModuleStatus(status: DevelopmentModuleStatus, module: DevelopmentModule): void {
  module.selectedStatus = status;
  switch (status) {
    case "planned":
    case "inProgress":
      module.criteriaAccepted = false;
      module.qaAccepted = false;
      module.implemented = false;
      break;
    case "implemented":
      module.criteriaAccepted = false;
      module.qaAccepted = false;
      module.implemented = true;
      break;
    case "qaVerified":
      module.criteriaAccepted = false;
      module.qaAccepted = true;
      module.implemented = true;
      break;
    case "criteriaAccepted":
      module.criteriaAccepted = true;
      break;
  }
}

/** SF Symbol names Focus Queue draws for each status (for a renderer icon mapping). */
export const MODULE_STATUS_SYMBOLS: Readonly<Record<DevelopmentModuleStatus, string>> = Object.freeze({
  planned: "circle",
  inProgress: "circle.lefthalf.filled",
  implemented: "checkmark.circle.fill",
  qaVerified: "checkmark.shield.fill",
  criteriaAccepted: "checkmark.seal.fill",
});
