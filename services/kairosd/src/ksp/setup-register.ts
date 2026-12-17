// Pre-lock-safe registration only. Storage/domain/Git/native modules are loaded
// by the coordinator's existing Step4 after the singleton lock is acquired.
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry } from "./handlers.js";
import type { SetupSource } from "./setup.js";
import type { TaskUpdateTrigger } from "./cleanup-register.js";

const TYPES = ["project.create", "project.add_repository", "task.create",
  "task.update", // KAI-091 lane 1
  "agent.update", // KAI-091 lane 10
  "agent.activity", // KAI-104
  "project.update", // KAI-156 lane F
] as const;

const CLOSING = new Set(["resolved", "cancelled"]);

/** `trigger` is task.update's closed-status cleanup (KAI-088 lane B); kairosd passes it, setup tests do not. */
export function registerSetup(handlers: HandlerRegistry, source: () => Promise<SetupSource>, trigger?: TaskUpdateTrigger): void {
  for (const type of TYPES) handlers.register(type, async (request, body) => {
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "setup requires a compatible writable connection"));
    // M12: an operate-level device may send task.update (the KSP server already checked its access
    // level and project scope), but not a close: resolving or cancelling runs cleanup, which stays
    // desktop-only (master plan M12; KAI-094 lead, 2026-11-30).
    // A respond-level device may send task.create in a project of its scope (KAI-094 round 2, lead 2026-12-02).
    const remoteTaskUpdate = type === "task.update" && request.role === "remote";
    const remoteTaskCreate = type === "task.create" && request.role === "remote";
    if (request.role !== "cli" && request.role !== "desktop" && !remoteTaskUpdate && !remoteTaskCreate) return failWith(kspError("E_ROLE_FORBIDDEN", "only desktop and cli may change setup"));
    if (remoteTaskUpdate && CLOSING.has(String(body["status"]))) return failWith(kspError("E_ACCESS_LEVEL", "closing a task runs cleanup, which only the desktop or CLI may do"));
    if (type !== "task.update" || trigger === undefined) return (await source()).mutate(type, body, request.role);
    trigger.before(body);
    const updated = (await (await source()).mutate(type, body, request.role)) as Record<string, unknown>;
    return trigger.after(updated, body, request.role);
  });
  handlers.register("task.list", async (request, body) => (await source()).tasks(body, request));
  // KAI-156 lane F: a task by its current or former key (roles desktop and cli, from the registry).
  // A report token (an agent's tool shell) resolves only its own task, as task.list answers it.
  handlers.register("task.resolve", async (request, body) => {
    const found = await (await source()).resolveTask(body) as { task_id: string };
    if (request.role === "hook" && found.task_id !== request.binding?.task_id) return failWith(kspError("E_NOT_FOUND", "no task with that key", { key: body["key"] }));
    return found;
  });
}
