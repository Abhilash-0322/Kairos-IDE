// KAI-117: pre-lock-safe registration of the Reports group (reports.schema.json, M11 section 8).
// The service, with storage, loads later (daemon.ts). Roles come from the registry: desktop and
// cli only, no hook grants, never remote.
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry, type RequestContext } from "../ksp/handlers.js";
import type { ReportsService } from "./service.js";

export function registerReports(handlers: HandlerRegistry, service: () => Promise<ReportsService | null>): void {
  const ready = async (): Promise<ReportsService> => {
    const s = await service();
    return s ?? failWith(kspError("E_NOT_READY", "reports are unavailable in this kairosd"));
  };
  const writable = (request: RequestContext, type: string): void => {
    if (request.readonly) failWith(kspError("E_PROTOCOL_MAJOR", `${type} requires a compatible writable connection`));
  };
  handlers.register("report.generate", async (request, body) => {
    writable(request, "report.generate");
    return (await ready()).generate(body, request.role);
  });
  handlers.register("report.cancel", async (request, body) => {
    writable(request, "report.cancel");
    return (await ready()).cancel(body, request.role);
  });
  handlers.register("report.mark_read", async (request, body) => {
    writable(request, "report.mark_read");
    return (await ready()).markRead(body, request.role);
  });
  handlers.register("report.schedule_set", async (request, body) => {
    writable(request, "report.schedule_set");
    return (await ready()).scheduleSet(body, request.role);
  });
  handlers.register("report.schedule_delete", async (request, body) => {
    writable(request, "report.schedule_delete");
    return (await ready()).scheduleDelete(body, request.role);
  });
  handlers.register("report.list", async (_request, body) => (await ready()).list(body));
  handlers.register("report.get", async (_request, body) => (await ready()).get(body));
  handlers.register("report.schedules", async () => (await ready()).schedules());
}
