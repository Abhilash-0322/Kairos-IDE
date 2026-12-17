// Pre-lock-safe registration for M9 section 7.6's remote commands (KAI-088 lane C), like
// ksp/setup-register.ts: Git, gh, and storage load later, after the singleton lock (step 4).
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry } from "../ksp/handlers.js";
import type { RemoteSource } from "./remote.js";

export const REMOTE_HANDLER_MODULE = new URL("./remote-module.js", import.meta.url).href;
export const REMOTE_MUTATIONS = ["workspace.fetch", "workspace.push", "workspace.pr_create", "workspace.remote_delete", "repository.configure"] as const;

/** Desktop and cli only; mutations need a writable connection. Nothing here runs without a request. */
export function registerRemote(handlers: HandlerRegistry, source: () => Promise<RemoteSource>): void {
  for (const type of REMOTE_MUTATIONS) handlers.register(type, async (request, body) => {
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "remote commands require a compatible writable connection"));
    if (request.role !== "cli" && request.role !== "desktop") return failWith(kspError("E_ROLE_FORBIDDEN", "only desktop and cli may run remote commands"));
    return (await source()).mutate(type, body, request.role);
  });
  handlers.register("workspace.pr_view", async (request, body) => {
    if (request.role !== "cli" && request.role !== "desktop") return failWith(kspError("E_ROLE_FORBIDDEN", "only desktop and cli may read pull requests"));
    return (await source()).prView(body);
  });
}
