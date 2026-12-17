// KAI-110 lane 2: pre-lock-safe registration of the development tool methods. The service, with
// storage, loads at step 4 (daemon.ts). Roles come from the registry: desktop and cli, no hook
// grants, remote_access null.
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry } from "../../ksp/handlers.js";
import type { DevelopmentTools } from "./service.js";

const writable = (readonly: boolean, type: string) => {
  if (readonly) failWith(kspError("E_PROTOCOL_MAJOR", `${type} requires a compatible writable connection`));
};

export function registerDevelopmentTools(handlers: HandlerRegistry, tools: () => Promise<DevelopmentTools>): void {
  handlers.register("development.guideline", async (_request, body) => (await tools()).guideline(body));
  handlers.register("development.steward_state", async (_request, body) => (await tools()).stewardState(body));
  handlers.register("development.contracts", async (_request, body) => (await tools()).contracts(body));
  handlers.register("development.sync", async (request, body) => {
    writable(request.readonly, "development.sync");
    return (await tools()).sync(body, request.role);
  });
  handlers.register("development.map", async (request, body) => {
    writable(request.readonly, "development.map");
    return (await tools()).map(body, request.role);
  });
  handlers.register("development.contract_sign", async (request, body) => {
    writable(request.readonly, "development.contract_sign");
    return (await tools()).contractSign(body, request.role);
  });
  handlers.register("development.contract_revoke", async (request, body) => {
    writable(request.readonly, "development.contract_revoke");
    return (await tools()).contractRevoke(body, request.role);
  });
  handlers.register("development.contract_discard_draft", async (request, body) => {
    writable(request.readonly, "development.contract_discard_draft");
    return (await tools()).contractDiscardDraft(body, request.role);
  });
  handlers.register("development.contract_generate", async (request, body) => {
    writable(request.readonly, "development.contract_generate");
    return (await tools()).contractGenerate(body, request.role);
  });
}
