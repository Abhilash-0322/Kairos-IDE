// One optional task snapshot for a task-scoped text list. Legacy sessions and
// unfiltered lists do not have the identity needed for a resolved status join.
import { isId } from "@kairos/domain";
import type { Key } from "./attach.js";
import type { Connection } from "./connect.js";
import { KspRequestError } from "./errors.js";
import { matchTaskStatus, sessionStatusKey, type MatchedSessionStatus } from "./status.js";

export async function readTaskStatuses(connection: Pick<Connection, "call">, taskId: string | undefined, sessions: readonly Key[]): Promise<Map<string, MatchedSessionStatus>> {
  const statuses = new Map<string, MatchedSessionStatus>();
  if (!isId(taskId) || sessions.length === 0) return statuses;
  let snapshot: Record<string, unknown>;
  try {
    snapshot = await connection.call("task.get", { task_id: taskId });
  } catch (error) {
    // Older daemons may not serve task snapshots; spike task IDs can also
    // have no corresponding identity row. Other refusals/transport loss remain visible.
    if (error instanceof KspRequestError && ["E_NOT_FOUND", "E_UNKNOWN_TYPE"].includes(error.error.code)) return statuses;
    throw error;
  }
  for (const session of sessions) {
    const resolved = matchTaskStatus(session, taskId, snapshot);
    if (resolved !== undefined) statuses.set(sessionStatusKey(session), resolved);
  }
  return statuses;
}
