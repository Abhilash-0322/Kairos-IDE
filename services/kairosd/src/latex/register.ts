// Registration of `file.compile_latex` (KAI-122 lane I). Roles come from the registry row:
// desktop and cli, no hook grants, never remote. The service loads with the Files group (step 4).
import type { HandlerRegistry } from "../ksp/handlers.js";
import type { LatexService } from "./service.js";

export function registerLatex(handlers: HandlerRegistry, service: () => Promise<LatexService>): void {
  handlers.register("file.compile_latex", async (_request, body) => (await service()).compile(body));
}
