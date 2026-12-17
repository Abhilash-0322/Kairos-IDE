// Pre-lock-safe registration of the M7 library rows (docs/modules/m7-library.md section 5). The
// service, with storage and @kairos/library, loads at step 4 (library/service.ts). Roles and
// runtime-token kinds come from the registry: the hook role with the report token may commit,
// document, link, list, and get, and only within its own task's project. library.delete (KAI-156)
// is desktop and cli only: a report token adds evidence and never erases it.
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry, type RequestContext } from "../ksp/handlers.js";
import type { LibraryService } from "./service.js";

const writable = (type: string, request: RequestContext) => {
  if (request.readonly) failWith(kspError("E_PROTOCOL_MAJOR", `${type} requires a compatible writable connection`));
};

export function registerLibrary(handlers: HandlerRegistry, service: () => Promise<LibraryService>): void {
  handlers.register("library.commit", async (request, body) => (writable("library.commit", request), (await service()).commit(body, request)));
  handlers.register("library.document", async (request, body) => (writable("library.document", request), (await service()).document(body, request)));
  handlers.register("library.link", async (request, body) => (writable("library.link", request), (await service()).link(body, request)));
  handlers.register("library.unlink", async (request, body) => (writable("library.unlink", request), (await service()).unlink(body, request)));
  handlers.register("library.delete", async (request, body) => (writable("library.delete", request), (await service()).delete(body, request)));
  handlers.register("library.export", async (request, body) => (writable("library.export", request), (await service()).export(body, request)));
  handlers.register("library.list", async (request, body) => (await service()).list(body, request));
  handlers.register("library.get", async (_request, body) => (await service()).get(body));
  handlers.register("library.validate", async (_request, body) => (await service()).validate(body));
}
