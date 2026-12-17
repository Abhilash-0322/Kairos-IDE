// KAI-130: pre-lock-safe registration of the QChat group (qchat.schema.json). The service loads
// with storage (daemon.ts step 4); roles come from the registry (desktop and cli; qchat.get also
// remote at observe, KAI-186). Mutations are
// refused before kairosd is ready by the handler table's class rule, and on a readonly connection here.
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry, type RequestContext } from "../ksp/handlers.js";
import type { QChatService } from "./service.js";

const WRITES = new Set(["qchat.send", "qchat.stop", "qchat.clear", "qchat.tab.create", "qchat.tab.close", "qchat.tab.select"]);

export function registerQChat(handlers: HandlerRegistry, service: () => Promise<QChatService | null>): void {
  const rows: [string, (s: QChatService, request: RequestContext, body: Record<string, unknown>) => Promise<object>][] = [
    ["qchat.get", (s, r, b) => s.get(r, b)],
    ["qchat.send", (s, r, b) => s.send(r, b)],
    ["qchat.stop", (s, r, b) => s.stop(r, b)],
    ["qchat.clear", (s, r, b) => s.clear(r, b)],
    ["qchat.tab.create", (s, r, b) => s.tabCreate(r, b)],
    ["qchat.tab.close", (s, r, b) => s.tabClose(r, b)],
    ["qchat.tab.select", (s, r, b) => s.tabSelect(r, b)],
  ];
  for (const [type, run] of rows) {
    handlers.register(type, async (request, body) => {
      if (WRITES.has(type) && request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", `${type} requires a compatible writable connection`));
      // KAI-186: a paired phone reads a task's Orchestrator chat (qchat.get, remote observe; the
      // gateway's project scope requires task:<KEY>). Every write stays desktop and cli.
      const reader = type === "qchat.get" && request.role === "remote";
      if (request.role !== "desktop" && request.role !== "cli" && !reader) return failWith(kspError("E_ROLE_FORBIDDEN", "only desktop and cli use QChat"));
      const s = await service();
      if (s === null) return failWith(kspError("E_NOT_READY", "QChat is unavailable; see kairosd's trace for qchat.unavailable", undefined, true));
      return run(s, request, body);
    });
  }
}
