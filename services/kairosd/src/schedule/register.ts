// KAI-128 lane 1: pre-lock-safe registration of the Schedules group (schedules.schema.json, M8
// section 3.7). The service, with storage, loads later (daemon.ts); until then every request
// answers E_NOT_READY. Roles come from the registry: desktop and cli locally; a paired device
// reads at observe and writes at operate, scoped by the schedule's task (remote/scope.ts).
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry, type RequestContext } from "../ksp/handlers.js";
import type { ScheduleService } from "./service.js";

export function registerSchedules(handlers: HandlerRegistry, service: () => Promise<ScheduleService | null>): void {
  const ready = async (): Promise<ScheduleService> => {
    const s = await service();
    return s ?? failWith(kspError("E_NOT_READY", "schedules are unavailable in this kairosd"));
  };
  const writable = (request: RequestContext, type: string): void => {
    if (request.readonly) failWith(kspError("E_PROTOCOL_MAJOR", `${type} requires a compatible writable connection`));
  };
  handlers.register("schedule.list", async (_request, body) => (await ready()).list(body));
  handlers.register("schedule.add", async (request, body) => {
    writable(request, "schedule.add");
    return (await ready()).add(body, request.role);
  });
  handlers.register("schedule.cancel", async (request, body) => {
    writable(request, "schedule.cancel");
    return (await ready()).cancel(body, request.role);
  });
  handlers.register("schedule.retime", async (request, body) => {
    writable(request, "schedule.retime");
    return (await ready()).retime(body, request.role);
  });
}
