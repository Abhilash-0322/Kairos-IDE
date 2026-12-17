// KAI-110 lane 1: pre-lock-safe registration of the Development group (development.schema.json).
// The service, with storage, loads at step 4 (daemon.ts). Roles come from the registry: desktop
// and cli only, no hook grants, no remote access.
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry } from "../ksp/handlers.js";
import type { DevelopmentService } from "./service.js";

export function registerDevelopment(handlers: HandlerRegistry, service: () => Promise<DevelopmentService>): void {
  handlers.register("development.get", async (_request, body) => (await service()).get(body));
  handlers.register("development.mutate", async (request, body) => {
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "development.mutate requires a compatible writable connection"));
    return (await service()).mutate(body, request.role);
  });
}
