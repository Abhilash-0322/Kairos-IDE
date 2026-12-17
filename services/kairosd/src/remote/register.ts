// M12 KSP handlers (KAI-094 strategy section 6.3). Pre-lock-safe like ksp/setup-register.ts:
// the service exists only after storage opens at startup step 4, so each handler awaits it.
// remote.* and device.* rows are desktop and cli only in the registry; the role checks here
// are a second wall. remote.whoami is the remote role's only row of its own.
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry, type RequestContext } from "../ksp/handlers.js";
import type { RemoteService } from "./service.js";
import type { RemoteStore } from "./store.js";
import { deviceView } from "./views.js";

export type RemoteParts = { service: RemoteService; store: RemoteStore };

function local(request: RequestContext): string {
  if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "remote access settings need a compatible writable connection"));
  if (request.role !== "desktop" && request.role !== "cli") return failWith(kspError("E_ROLE_FORBIDDEN", "only desktop and cli manage remote access"));
  return request.role;
}

export function registerRemoteAccess(handlers: HandlerRegistry, parts: () => Promise<RemoteParts>): void {
  handlers
    .register("remote.status", async (request) => {
      if (request.role !== "desktop" && request.role !== "cli") return failWith(kspError("E_ROLE_FORBIDDEN", "only desktop and cli read remote access status"));
      return (await parts()).service.refresh();
    })
    .register("remote.configure", async (request, body) => {
      const role = local(request);
      return (await parts()).service.configure(body, role);
    }, { serial: true })
    .register("device.pair_begin", async (request, body) => {
      const role = local(request);
      const { service, store } = await parts();
      const result = await store.pairBegin(body, role, service.pairOrigin());
      service.offerChanged();
      return result;
    }, { serial: true })
    .register("device.pair_cancel", async (request, body) => {
      const role = local(request);
      const { service, store } = await parts();
      const result = await store.pairCancel(body, role);
      service.offerChanged();
      return result;
    }, { serial: true })
    .register("device.list", async (request, body) => {
      if (request.role !== "desktop" && request.role !== "cli") return failWith(kspError("E_ROLE_FORBIDDEN", "only desktop and cli list devices"));
      return (await parts()).service.listView(body["include_revoked"] === true);
    })
    .register("device.update", async (request, body) => {
      const role = local(request);
      const { service, store } = await parts();
      const { device, receipt } = await store.update(body, role);
      service.updated(device);
      return { ...deviceView(device, service.connected(device.device_id)), receipt };
    }, { serial: true })
    .register("device.revoke", async (request, body) => {
      const role = local(request);
      const { service, store } = await parts();
      const { device, receipt } = await store.revoke(body, role);
      // Also on a replayed revoke: closing a revoked device's sockets is always right.
      service.revoked(device.device_id);
      return { ...deviceView(device, false), receipt };
    }, { serial: true })
    .register("remote.whoami", (request) => {
      const grant = request.remote ?? null;
      if (request.role !== "remote" || grant === null) return failWith(kspError("E_ROLE_FORBIDDEN", "remote.whoami answers only a paired device"));
      return { device_id: grant.device_id, label: grant.label, access: grant.access, project_scope: grant.project_scope };
    });
}
