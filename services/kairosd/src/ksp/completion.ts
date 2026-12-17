// agent.report kind "completion" (M8 sections 4, 9 and 11; M4 section 5.2; outline 1.9). The agent
// sends it through the Kairos CLI with its report token, so only a bound `hook` connection holding
// a report token reaches this handler (the server checks the registry's hook_tokens first).
//
// kairosd resolves each validation artifact under M8 section 9's containment rule against the two
// roots (the agent's workspace and its task's M6 folder) with @kairos/domain's evaluateCompletion,
// reads the workspace view for head_oid and observed_diff, and commits the existing storage op
// `agent.report_completion` as an ordinary receipted command, so a retry replays its receipt.
// Kairos never runs an artifact's `command` (section 9 security rule 1).
//
// After a fresh commit, the claimed outcome is handed to the capture feed (origin agent, source
// agent_event), whatever the verdict: capture judges durability, M8 judges completion.
import { join } from "node:path";
import { evaluateCompletion, type CapturedStatusInputs } from "@kairos/domain";
import { inputHash, kspError, KSP_LIMITS } from "@kairos/ksp/ksp";
import { STORAGE_CODES, UUID_V7, type CommandMeta, type CommandOutcome } from "@kairos/storage";
import { statusCommitResult } from "./attention.js";
import { failWith, KspFailure, type RuntimeBinding } from "./handlers.js";
import type { CommittedStatusObserver } from "./status-source.js";

/** M8 section 11: an agent.report body over 64 KiB is refused. */
export const MAX_REPORT_BODY = 65_536;
export const COMPLETION_ROOTS_QUERY = "completion.roots";

const FIELDS = ["kind", "session_id", "runtime_epoch", "claimed_outcome", "validation_artifacts", "remaining_risks"] as const;

export interface CompletionStorage {
  command(name: string, args: unknown, meta: CommandMeta): Promise<CommandOutcome>;
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

/** One committed completion, as the capture feed receives it. */
export type CompletionCapture = {
  completion_id: string;
  verified: boolean;
  session_id: string;
  agent_id: string;
  task_id: string;
  task_key: string;
  project_id: string;
  claimed_outcome: string;
};

export interface CompletionOptions {
  storage: CompletionStorage;
  /** `<support>`; the task root is `<support>/tasks/<key>` (M6 section 2). */
  support: string;
  /** M9's view of a workspace, for head_oid and observed_diff; null when it cannot be read. */
  inspect(workspaceId: string): Promise<{ head_oid: string | null; base_oid: string | null; ahead: number | null; behind: number | null; dirty: unknown } | null>;
  /** Receives each fresh completion's summary for the capture feed. Never throws into the report. */
  capture(completion: CompletionCapture): void;
  observer?: CommittedStatusObserver;
  trace(event: string, fields: object): void;
  now?: () => number;
}

interface Roots { workspace_id: string; workspace: string | null; task_id: string; task_key: string; project_id: string; agent_id: string }
interface ReceiptRow { command_type: string; input_hash: string; result_json: string; committed_at: number }

const invalid = (message: string, details?: Record<string, unknown>): never => failWith(kspError("E_INVALID_ARGUMENT", message, details));

function mapped(error: unknown): never {
  if (error instanceof KspFailure) throw error;
  const e = error as { code?: string; message?: string; details?: Record<string, unknown> };
  if (typeof e.code === "string" && e.code.startsWith("E_")) return failWith(kspError(e.code, e.message ?? e.code, e.details));
  const entry = e.code === undefined ? undefined : STORAGE_CODES[e.code as keyof typeof STORAGE_CODES];
  if (entry) return failWith(kspError(entry.ksp, e.message ?? "storage refused the completion", e.details));
  throw error;
}

export function createCompletionHandler(options: CompletionOptions): (binding: RuntimeBinding, body: Record<string, unknown>) => Promise<object> {
  const { storage, trace } = options;
  const now = options.now ?? Date.now;
  const receipt = (id: string) => storage.query<ReceiptRow | null>("receipt.get", { command_id: id });
  const answer = (row: ReceiptRow, meta: CommandMeta, replayed: boolean): object => {
    if (row.command_type !== meta.command_type || row.input_hash !== meta.input_hash) {
      return failWith(kspError("E_IDEMPOTENCY_CONFLICT", "command_id was already used for a different request", { committed_at: new Date(row.committed_at).toISOString() }));
    }
    const result = JSON.parse(row.result_json) as Record<string, unknown>;
    const { status_capture: _capture, status_capture_failed: _failed, ...body } = result;
    return { kind: "completion", ...body, receipt: { command_id: meta.command_id, type: meta.command_type, input_hash: meta.input_hash, committed_at: new Date(row.committed_at).toISOString(), replayed } };
  };

  return async (binding, raw) => {
    try {
      if (binding.kind !== "report") return failWith(kspError("E_RUNTIME_TOKEN", "this runtime token does not allow that request"));
      const size = Buffer.byteLength(JSON.stringify(raw), "utf8");
      if (size > MAX_REPORT_BODY) return invalid(`the agent.report body is ${size} bytes; the limit is ${MAX_REPORT_BODY}`, { limit: MAX_REPORT_BODY });
      const commandId = raw["command_id"];
      if (typeof commandId !== "string" || !UUID_V7.test(commandId)) return invalid("command_id must be a lowercase UUIDv7");
      // The server already refused a body naming another session or epoch (E_RUNTIME_TOKEN).
      const body = Object.fromEntries(FIELDS.map((field) => [field, raw[field]]));
      const meta: CommandMeta = { command_id: commandId, command_type: "agent.report", input_hash: inputHash(body), client_role: "hook" };
      const prior = await receipt(commandId);
      if (prior !== null) return answer(prior, meta, true);
      const minted = Number.parseInt(commandId.slice(0, 8) + commandId.slice(9, 13), 16);
      if (minted > now() + 24 * 3_600_000) return invalid("command_id is more than 24 hours in the future");
      if (now() - minted > KSP_LIMITS.command_id_max_age_ms) return failWith(kspError("E_COMMAND_EXPIRED", "command_id expired without a receipt"));

      const roots = await storage.query<Roots | null>(COMPLETION_ROOTS_QUERY, { session_id: binding.session_id });
      if (roots === null) return failWith(kspError("E_NOT_FOUND", "no session with that session_id"));
      const evaluation = evaluateCompletion(
        { claimed_outcome: raw["claimed_outcome"], validation_artifacts: raw["validation_artifacts"], remaining_risks: raw["remaining_risks"] },
        { workspace: roots.workspace, task: join(options.support, "tasks", roots.task_key) },
      );
      let view = null;
      try {
        view = await options.inspect(roots.workspace_id);
      } catch (error) {
        trace("attention.completion_workspace_unreadable", { message: (error as Error).message });
      }
      const observed = view === null ? null : { base_oid: view.base_oid, head_oid: view.head_oid, ahead: view.ahead, behind: view.behind, dirty: view.dirty };
      let outcome: CommandOutcome;
      try {
        outcome = await storage.command("agent.report_completion", {
          session_id: binding.session_id,
          runtime_epoch: binding.runtime_epoch,
          claimed_outcome: raw["claimed_outcome"],
          validation_artifacts: raw["validation_artifacts"],
          remaining_risks: raw["remaining_risks"],
          evaluation,
          observed,
          head_oid: view?.head_oid ?? null,
          capture_status: true,
        }, meta);
      } catch (error) {
        if ((error as { code?: string }).code !== "S_CONFLICT") throw error;
        const committed = await receipt(commandId);
        if (committed !== null) return answer(committed, meta, true);
        throw error;
      }
      if (!("result" in outcome)) throw new Error("agent.report_completion must commit an ordinary receipt");
      const result = outcome.result as { completion_id: string; verified: boolean; status_capture?: CapturedStatusInputs | null; status_capture_failed?: boolean };
      statusCommitResult(result, options.observer, () => trace("analytics.dropped", { stream: "status_samples", rows: 1, reason: "completion capture" }));
      const row = await receipt(commandId);
      if (row === null) throw new Error("agent.report_completion committed without its receipt");
      if (!outcome.replayed) {
        try {
          options.capture({
            completion_id: result.completion_id,
            verified: result.verified,
            session_id: binding.session_id,
            agent_id: roots.agent_id,
            task_id: roots.task_id,
            task_key: roots.task_key,
            project_id: roots.project_id,
            claimed_outcome: String(raw["claimed_outcome"] ?? ""),
          });
        } catch (error) {
          trace("attention.completion_capture_failed", { message: (error as Error).message });
        }
      }
      trace("ksp.completion", { completion_id: result.completion_id, verified: result.verified, replayed: outcome.replayed });
      return answer(row, meta, outcome.replayed);
    } catch (error) {
      return mapped(error);
    }
  };
}
