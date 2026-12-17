// The handler module the storage workers import (M5 section 5.1). kairosd passes
// DOMAIN_HANDLER_MODULE in `handlerModules`; functions never cross the worker boundary.
// session.create and session.resume are journaled composites that outline 1.7 builds from
// createLaunchIntent and resumeSession with M1's and M9's fragments, so they are not here.
import { attentionAcknowledge, attentionNoticeView, attentionNotify, attentionRaise, attentionRaiseFault, attentionResolveFault, reportCompletion, sweepExpiredNotices } from "./attention/handlers.js";
import { notificationClaim, notificationReport } from "./attention/notify.js";
import { recordSessionObservation } from "./attention/observe.js";
import { attentionQueries } from "./attention/queries.js";
import { captureStatusInputs, withStatusCapture, type StatusCaptureTarget } from "./attention/snapshot.js";
import { updateAgent } from "./agent-update.js";
import { setAgentActivity } from "./agent-activity.js";
import { markRoleTold, recordLaunchRole, roleQueries } from "./agent-role.js";
import { addProjectRepository, applyRuntimeTrigger, bindProviderIdentity, createProject, createTask, reportStage, setupProject, updateTask } from "./identity.js";
import { updateProject } from "./project-update.js";
import { placementMatchScope, placementRepositories, projectRepositories, resolvePlacement } from "./placement.js";
import { queries as identityQueries } from "./queries.js";
import { traceToTask } from "./trace.js";
import type { DomainTx } from "./tx.js";

export const handlers: Record<string, (tx: DomainTx, args: unknown) => unknown> = {
  "project.create": createProject,
  "project.add_repository": addProjectRepository,
  "project.setup": setupProject, // KAI-110 lane 3: the project wizard's one receipted command
  "project.update": updateProject, // KAI-156 lane F: change the task prefix, optionally rekey
  "task.create": createTask,
  "task.update": updateTask,
  "agent.update": updateAgent, // KAI-091 lane 10
  "agent.activity": setAgentActivity, // KAI-104
  "agent.launch_role": recordLaunchRole, // KAI-236
  "agent.role_told": markRoleTold, // KAI-236
  // KAI-088: Focus Queue-style placement (M8 section 3.6); the caller supplies the Git facts.
  "placement.resolve": resolvePlacement,
  "agent.report_stage": reportStage,
  "agent.bind_provider_identity": bindProviderIdentity,
  "session.apply_trigger": (tx, args) => withStatusCapture(tx, args, () => applyRuntimeTrigger(tx, args)),
  // M20 (outline 1.9) and M8 section 9.
  "attention.raise": attentionRaise,
  "attention.acknowledge": attentionAcknowledge,
  "attention.raise_fault": attentionRaiseFault,
  "attention.resolve_fault": attentionResolveFault,
  "attention.notify": attentionNotify, // KAI-156: `kairos notify`
  "attention.notice_view": attentionNoticeView, // KAI-231: mark task notices viewed
  "attention.sweep_notices": sweepExpiredNotices, // KAI-231: auto-clear expired task notices
  // KAI-118: device delivery receipts, one claim per attention record and channel (M20 device delivery).
  "notification.claim": notificationClaim,
  "notification.report": notificationReport,
  "agent.report_completion": (tx, args) => withStatusCapture(tx, args, () => reportCompletion(tx, args)),
  // M8 section 8.1: a status observation and the transition it drives (kairosd's hook sink, `apply`).
  "session.record_observation": (tx, args) => withStatusCapture(tx, args, () => recordSessionObservation(tx, args)),
  // Coherent internal capture: no row, event or receipt is appended by this handler.
  "attention.capture_status": (tx, args) => captureStatusInputs(tx, args as StatusCaptureTarget),
};

export const queries = {
  ...identityQueries,
  ...attentionQueries,
  ...roleQueries, // KAI-236
  /** M8 section 3.5 B4 trace suite (M8-C3), run on the read-only connection. */
  "trace.task_ids": traceToTask,
  "placement.repositories": placementRepositories,
  "placement.match_scope": placementMatchScope, // KAI-152: the task matcher's open tasks
  "project.repositories": projectRepositories, // KAI-099
};
