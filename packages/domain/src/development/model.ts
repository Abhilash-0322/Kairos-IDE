// KAI-110: the per-project development process, ported from Focus Queue
// (ECCFocusQueue Sources/FocusQueueCore/DevelopmentProcess.swift, FOC-117 / FOC-158).
// Planning → Phase 0 → Modules → Phase N−1 → Phase N. The state lives in
// `development.json` beside the project's plan.md (`<support>/projects/<project_id>/`);
// a file with `enabled === true` is the feature flag.
//
// Browser-safe: no Node imports. The renderer imports this through
// `@kairos/domain/development`; kairosd owns the file and every write.
//
// JSON shape: identical keys to Focus Queue's development.json, so an FQ file maps
// field for field. Dates are ISO 8601 strings here; Focus Queue writes Apple
// reference-date seconds (seconds since 2001-01-01T00:00:00Z), which the importer converts.

export const DEVELOPMENT_FILE_NAME = "development.json";
export const DEVELOPMENT_SCHEMA_VERSION = 1;

export const DEVELOPMENT_PHASES = ["planning", "phase0", "implementation", "prerelease", "release"] as const;
export type DevelopmentPhase = (typeof DEVELOPMENT_PHASES)[number];

export const PHASE_TITLES: Readonly<Record<DevelopmentPhase, string>> = {
  planning: "Planning",
  phase0: "Phase 0",
  implementation: "Modules",
  prerelease: "Phase N−1",
  release: "Phase N",
};

export function isDevelopmentPhase(value: unknown): value is DevelopmentPhase {
  return typeof value === "string" && (DEVELOPMENT_PHASES as readonly string[]).includes(value);
}

/** The phase after `phase`, or null for the last. */
export function nextPhase(phase: DevelopmentPhase): DevelopmentPhase | null {
  const index = DEVELOPMENT_PHASES.indexOf(phase);
  return index >= 0 && index + 1 < DEVELOPMENT_PHASES.length ? DEVELOPMENT_PHASES[index + 1]! : null;
}

export const STEP_STATUSES = ["pending", "inProgress", "done", "accepted"] as const;
export type DevelopmentStepStatus = (typeof STEP_STATUSES)[number];

/** Automatic updates only raise a step; this order defines "raise". */
export const STEP_STATUS_RANK: Readonly<Record<DevelopmentStepStatus, number>> = {
  pending: 0,
  inProgress: 1,
  done: 2,
  accepted: 3,
};

export function isStepComplete(status: DevelopmentStepStatus): boolean {
  return status === "done" || status === "accepted";
}

/** Focus Queue's marker labels (ProjectTabView.swift `DevelopmentStepStatus.label`). */
export const STEP_STATUS_LABELS: Readonly<Record<DevelopmentStepStatus, string>> = {
  pending: "Pending",
  inProgress: "Active",
  done: "Done",
  accepted: "Accepted",
};

/** Clicking the marker moves toward complete: pending or active → done → accepted. */
export function completeAdvance(status: DevelopmentStepStatus): DevelopmentStepStatus {
  return status === "pending" || status === "inProgress" ? "done" : "accepted";
}

/** Who last changed a step or link. Automatic sources never override a human. */
export type DevelopmentUpdateSource = "human" | "tasks" | "steward";

/** One step in the static catalog (see catalog.ts). State lives in DevelopmentStepState. */
export interface DevelopmentStep {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  /** Files the step produces, relative to the project directory. */
  readonly artifacts: readonly string[];
  /** The planning guideline for the step (experimental; planning guidelines). */
  readonly guideline: string | null;
  /** Documents the step produces only while the project uses planning guidelines. */
  readonly guidelineArtifacts: readonly string[];
  /** Tracked and shown but never gates the phase, never current, never a next step. */
  readonly isExperimental: boolean;
}

export interface DevelopmentStepState {
  status: DevelopmentStepStatus;
  /** Human note, or the evidence an automatic source cited. */
  note?: string;
  updatedAt: string;
  /** Absent in files written before automatic updates existed; read as human. */
  source?: DevelopmentUpdateSource;
  /** Artifact file names the human checked off in the document viewer. */
  checkedArtifacts: string[];
}

/** Which step (and optionally module) a task serves. A null step marks the task outside the process. */
export interface DevelopmentTaskLink {
  phase: DevelopmentPhase;
  step: string | null;
  moduleID?: string;
  source: DevelopmentUpdateSource;
  updatedAt: string;
}

/** The last background steward pass. */
export interface DevelopmentStewardRun {
  signature: string;
  ranAt: string;
  model?: string;
  error?: string;
  summary?: string;
}

/** The task facts the process needs, independent of the task schema. `id` is the task key (KAI-001), uppercase. */
export interface DevelopmentTicket {
  id: string;
  title: string;
  summary: string;
  status: string;
  isOpen: boolean;
  updatedAt?: string;
}

export const MODULE_REVIEW_ORDERS = ["parallel", "sequential"] as const;
export type DevelopmentModuleReviewOrder = (typeof MODULE_REVIEW_ORDERS)[number];

export const MODULE_STATUSES = ["planned", "inProgress", "implemented", "qaVerified", "criteriaAccepted"] as const;
/** A module's place in the structured-output task cycle: the single colored status the tab shows. */
export type DevelopmentModuleStatus = (typeof MODULE_STATUSES)[number];

export const MODULE_STATUS_TITLES: Readonly<Record<DevelopmentModuleStatus, string>> = {
  planned: "Planned",
  inProgress: "In progress",
  implemented: "Implemented",
  qaVerified: "QA verified",
  criteriaAccepted: "Criteria accepted",
};

/** A feature module tracked through the process. */
export interface DevelopmentModule {
  id: string;
  name: string;
  /** Module design file, relative to the project directory (or `docs/modules/` in the repository). */
  file?: string;
  criteriaAccepted: boolean;
  /** Justification of completion was recorded for this module. */
  implemented: boolean;
  /** Human QA verified the module. */
  qaAccepted: boolean;
  /** Explicit human lifecycle choice. Absent retains task-derived progress. */
  selectedStatus?: DevelopmentModuleStatus;
}

export const CONTRACT_ROLES = ["engineering", "orchestrator"] as const;
export type AgentContractRole = (typeof CONTRACT_ROLES)[number];

/** The owner's sign-off of one role's contract. Only signed text reaches agents. */
export interface AgentContractSignoff {
  sha256: string;
  signedAt: string;
  signedBy: string;
  text: string;
}

export interface DevelopmentProcess {
  schemaVersion: number;
  /** The feature flag: absent file or false means no process in briefs or the tab. */
  enabled: boolean;
  currentPhase: DevelopmentPhase;
  /** State per catalog step id; a missing entry means pending. */
  steps: Record<string, DevelopmentStepState>;
  modules: DevelopmentModule[];
  /** Task key (uppercase) → the step it serves. */
  links: Record<string, DevelopmentTaskLink>;
  /** Task key (uppercase) → the task keys it waits on. Human-set. */
  dependencies: Record<string, string[]>;
  steward?: DevelopmentStewardRun;
  /** Role → the owner's sign-off of that agent contract. */
  contracts: Partial<Record<AgentContractRole, AgentContractSignoff>>;
  /** Experimental planning guidelines. Absent is off. */
  planningGuidelines?: boolean;
  /** Catalog document → this project's own file name (applies only with guidelines on). */
  artifactNames?: Record<string, string>;
  /** Absent is parallel, the default; only an explicit sequential choice is stored. */
  moduleReviewOrder?: "sequential";
  updatedAt: string;
}

export const DEVELOPMENT_ERROR_CODES = [
  "out_of_order_acceptance",
  "unknown_module",
  "unknown_step",
  "missing_artifact",
  "dependency_cycle",
  "malformed_file",
  "process_off",
] as const;
export type DevelopmentErrorCode = (typeof DEVELOPMENT_ERROR_CODES)[number];

/** A refused process edit. `message` is the user-facing text, ported from Focus Queue. */
export class DevelopmentProcessError extends Error {
  readonly code: DevelopmentErrorCode;
  readonly detail: Readonly<Record<string, unknown>>;
  constructor(code: DevelopmentErrorCode, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = "DevelopmentProcessError";
    this.code = code;
    this.detail = detail;
  }
}
