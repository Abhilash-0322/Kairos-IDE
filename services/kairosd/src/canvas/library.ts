// The canvas's library hand-off (M19 section 8). KAI-115 builds M7's `library.commit` in parallel;
// its logged shape is a receipted Mutation { command_id, task_id, kind, relative_path, path,
// label, ... } -> { artifact: { id, ... }, deduplicated, receipt }. Rather than import a module
// that may not exist yet, the canvas calls whatever handler the registry holds for that type at
// the moment of the finish, so the wiring needs no change when M7 lands.
import type { HandlerRegistry, RequestContext } from "../ksp/handlers.js";
import { KspFailure } from "../ksp/handlers.js";
import type { CanvasLibrarySink } from "./service.js";
import { pendingLibrarySink } from "./service.js";

export function registryLibrarySink(handlers: HandlerRegistry, newCommandId: () => string): CanvasLibrarySink {
  return async (input) => {
    const entry = handlers.get("library.commit");
    if (entry === undefined) return pendingLibrarySink(input);
    // kairosd calls on the desktop's behalf: the user clicked Save and Finish.
    const request = { connectionId: 0, socket: null, role: "desktop", capabilities: new Set<string>(), binding: null, readonly: false, remote: null } as unknown as RequestContext;
    try {
      const answer = (await entry.handler(request, { command_id: newCommandId(), ...input })) as { artifact?: { id?: unknown } };
      const id = answer.artifact?.id;
      return { status: "committed", artifact_id: typeof id === "string" ? id : null, reason: null };
    } catch (error) {
      const reason = error instanceof KspFailure ? `${error.error.code}: ${error.error.message}` : (error as Error).message;
      return { status: "failed", artifact_id: null, reason };
    }
  };
}
