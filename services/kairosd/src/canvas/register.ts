// Pre-lock-safe registration of the Canvas group (M19, docs/modules/m19-canvas.md). The service
// loads with storage (canvas/service.ts). Roles come from the registry: desktop, cli, and hook
// with the report token; a hook connection reaches only its own task's canvases.
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry, type RequestContext } from "../ksp/handlers.js";
import type { CanvasService } from "./service.js";

const WRITES = new Set(["canvas.open", "canvas.ack", "canvas.reply", "canvas.typing", "canvas.feedback", "canvas.upload", "canvas.end", "canvas.draft.put", "canvas.browser"]);

export function registerCanvas(handlers: HandlerRegistry, service: () => Promise<CanvasService>): void {
  const rows: [string, (s: CanvasService, request: RequestContext, body: Record<string, unknown>) => Promise<object>][] = [
    ["canvas.open", (s, r, b) => s.open(r, b)],
    ["canvas.list", (s, r, b) => s.list(r, b)],
    ["canvas.get", (s, r, b) => s.get(r, b)],
    ["canvas.read", (s, r, b) => s.read(r, b)],
    ["canvas.watch", (s, r, b) => s.watch(r, b)],
    ["canvas.await", (s, r, b) => s.await(r, b)],
    ["canvas.ack", (s, r, b) => s.ack(r, b)],
    ["canvas.reply", (s, r, b) => s.reply(r, b)],
    ["canvas.typing", (s, r, b) => s.typing(r, b)],
    ["canvas.feedback", (s, r, b) => s.feedback(r, b)],
    ["canvas.upload", (s, r, b) => s.upload(r, b)],
    ["canvas.end", (s, r, b) => s.end(r, b)],
    // KAI-119: drafts, frame tokens, and the loopback browser editor.
    ["canvas.draft.get", (s, r, b) => s.draftGet(r, b)],
    ["canvas.draft.put", (s, r, b) => s.draftPut(r, b)],
    ["canvas.frame", (s, r, b) => s.frame(r, b)],
    ["canvas.browser", (s, r, b) => s.browser(r, b)],
  ];
  for (const [type, run] of rows) {
    handlers.register(type, async (request, body) => {
      if (WRITES.has(type) && request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", `${type} requires a compatible writable connection`));
      return run(await service(), request, body);
    });
  }
}
