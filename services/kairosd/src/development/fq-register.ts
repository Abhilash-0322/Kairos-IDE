// KAI-110 lane 5: pre-lock-safe registration of the Focus Queue import (`development.fq_projects`,
// `development.import_fq`). The service loads at step 4 with storage (daemon.ts). Roles come from
// the registry: desktop and cli only, no hook grants, no remote access.
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry } from "../ksp/handlers.js";
import type { FqImportService } from "./fq-import.js";

export function registerDevelopmentFq(handlers: HandlerRegistry, service: () => Promise<FqImportService>): void {
  handlers.register("development.fq_projects", async (_request, body) => (await service()).projects(body));
  handlers.register("development.import_fq", async (request, body) => {
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "development.import_fq requires a compatible writable connection"));
    return (await service()).importFq(body, request.role);
  });
}
