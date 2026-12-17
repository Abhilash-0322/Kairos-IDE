// Pre-lock-safe registration of the Context group (M4 section 6.1, M6 section 7). The service
// itself, with storage and the context package, loads at step 4 (context/placement.ts). Roles and
// runtime-token kinds are enforced by the server from the registry: `data.place` and
// `context.read` accept the hook role with the report token only (M4 section 5.2).
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry } from "../ksp/handlers.js";
import type { ContextService } from "./placement.js";

export function registerContext(handlers: HandlerRegistry, service: () => Promise<ContextService>): void {
  handlers.register("data.place", async (request, body) => {
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "data.place requires a compatible writable connection"));
    return (await service()).place(body, request.role);
  });
  handlers.register("data.ensure", async (request, body) => {
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "data.ensure requires a compatible writable connection"));
    return (await service()).ensure(body, request.role);
  });
  handlers.register("context.read", async (_request, body) => (await service()).read(body));
}
