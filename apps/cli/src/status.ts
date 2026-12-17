// Resolved status always uses the domain formatter. The legacy SessionView
// fallback carries only coarse host state, with no inferred source or age.
import { formatStatus as sharedFormatStatus, formatHostStatus, statusViewProblems, type AttentionFacts, type CompletionDetail, type StatusView } from "@kairos/domain";
import type { Key } from "./attach.js";

export type SessionStatusInput = {
  state: string;
  session_id?: string;
  runtime_epoch?: number;
  /** M2's Exit; only the fields a person reads. */
  exit?: { reason?: string; exit_code?: number | null; signal?: string | null } | null;
};

export type MatchedSessionStatus = {
  key: Key & { runtime_id: string };
  status: StatusView;
  completion?: CompletionDetail;
  /** The agent's attention records, so an unviewed finished turn reads "ready for review" here as in the app (KAI-127, M20 section 7 rule 7). */
  records?: readonly AttentionFacts[];
};

const object = (value: unknown): Record<string, unknown> | null => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** Runtime identity, never the provider conversation or the live-only agent.runtime field. */
export const sessionStatusKey = (key: Key): string => `${key.session_id}/${key.runtime_epoch}`;

function completionDetail(raw: unknown, view: StatusView, key: MatchedSessionStatus["key"]): CompletionDetail | undefined {
  const detail = object(raw);
  if (detail === null || view.completion === null || detail["completion_id"] !== view.completion.completion_id || detail["verified"] !== view.completion.verified) return undefined;
  if (detail["runtime_id"] !== undefined && detail["runtime_id"] !== key.runtime_id) return undefined;
  if (detail["session_id"] !== undefined && detail["session_id"] !== key.session_id) return undefined;
  if (typeof detail["claimed_outcome"] !== "string" || !Array.isArray(detail["validation_artifacts"])) return undefined;
  // The server normalizes checked ArtifactRefs to {ok, path}. Never fall back
  // to a raw ref.path, command, or output_path, and never label refused refs as evidence.
  const paths = detail["validation_artifacts"].flatMap((value: unknown) => {
    const artifact = object(value);
    return artifact?.["ok"] === true && typeof artifact["path"] === "string" && artifact["path"].length > 0 ? [{ path: artifact["path"] }] : [];
  });
  if (view.completion.verified && paths.length === 0) return undefined;
  return { claimed_outcome: detail["claimed_outcome"], validation_artifacts: paths };
}

/** Join a task snapshot only when exactly one agent owns this resolved generation. */
export function matchTaskStatus(key: Key, taskId: string, response: unknown): MatchedSessionStatus | undefined {
  if (typeof key.session_id !== "string" || !Number.isInteger(key.runtime_epoch) || key.runtime_epoch < 1) return undefined;
  const task = object(object(response)?.["task"]);
  if (task === null || task["task_id"] !== taskId || !Array.isArray(task["agents"])) return undefined;
  const matches = task["agents"].flatMap((value: unknown) => {
    const agent = object(value);
    const runtime = object(agent?.["status_runtime"]);
    if (agent === null || runtime === null || agent["task_id"] !== taskId || runtime["session_id"] !== key.session_id || runtime["runtime_epoch"] !== key.runtime_epoch) return [];
    return [{ agent, runtime }];
  });
  if (matches.length !== 1) return undefined;
  const { agent, runtime } = matches[0]!;
  if (typeof runtime["runtime_id"] !== "string" || runtime["runtime_id"].length === 0 || statusViewProblems(agent["status"]).length > 0) return undefined;
  const generation = { ...key, runtime_id: runtime["runtime_id"] };
  const status = agent["status"] as StatusView;
  const completion = completionDetail(agent["latest_completion"], status, generation);
  const records = Array.isArray(agent["attention"]) ? agent["attention"].flatMap((value: unknown) => { const record = object(value); return record === null ? [] : [record as AttentionFacts]; }) : undefined;
  return { key: generation, status, ...(completion === undefined ? {} : { completion }), ...(records === undefined ? {} : { records }) };
}

/** The source a SessionView state comes from: kairosd's record of the host's report (M1 section 8). */
const SOURCE = "kairosd";

export function formatStatus(view: SessionStatusInput, now: number, resolved?: MatchedSessionStatus): string {
  if (resolved !== undefined && view.session_id === resolved.key.session_id && view.runtime_epoch === resolved.key.runtime_epoch && statusViewProblems(resolved.status).length === 0) {
    return sharedFormatStatus(resolved.status, now, resolved.completion, resolved.records);
  }
  return formatHostStatus({ state: view.state, source: SOURCE, age: "unknown", ...(view.exit === undefined ? {} : { exit: view.exit }) });
}
