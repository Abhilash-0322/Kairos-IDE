// M21 section 7 (KAI-193 L3): pre-lock-safe registration of the file sync rows (sync-files.schema.json).
// The service loads later with storage and the sync engine; until then, or when the engine is not
// built into this kairosd, every request answers E_NOT_READY, which the Devices screen shows as "not
// available yet". Roles come from the registry.
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry } from "../../ksp/handlers.js";
import { receipted, type ReceiptedStorage } from "../../ksp/receipted.js";
import type { StorageCodeMap } from "../../ksp/identity.js";
import { BlobUnavailable } from "./blobs.js";
import type { SyncFilesService } from "./service.js";

export interface SyncFilesKsp {
  service: SyncFilesService;
  storage: ReceiptedStorage;
  codes: StorageCodeMap;
}

const obj = (body: unknown): Record<string, unknown> => (body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {});

export function registerSyncFiles(handlers: HandlerRegistry, ready: () => Promise<SyncFilesKsp | null>): void {
  const parts = async (): Promise<SyncFilesKsp> => (await ready()) ?? failWith(kspError("E_NOT_READY", "file sync is not available in this kairosd yet"));
  handlers.register("sync.files.status", async (_request, body) => {
    const projectId = obj(body)["project_id"];
    return (await parts()).service.status(typeof projectId === "string" ? projectId : null);
  });
  handlers.register("sync.files.conflicts", async (_request, body) => {
    const b = obj(body);
    const conflicts = await (await parts()).service.conflicts({
      project_id: typeof b["project_id"] === "string" ? b["project_id"] : null,
      include_resolved: b["include_resolved"] === true,
      limit: typeof b["limit"] === "number" ? b["limit"] : 200,
    });
    return { conflicts };
  });
  handlers.register("sync.files.fetch", async (request, body) => {
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "sync.files.fetch requires a compatible writable connection"));
    const { service, storage, codes } = await parts();
    const { result, receipt } = await receipted<Record<string, unknown>>(storage, {
      type: "sync.files.fetch",
      handler: "sync_files.fetch_receipt",
      raw: obj(body),
      fields: ["file_id"],
      role: request.role,
      codes,
      effect: async (picked) => ({ ...(await service.fetchNow(String(picked["file_id"]))) }),
    });
    return { ...result, receipt };
  });
  handlers.register("sync.blob.get", async (_request, body) => {
    const b = obj(body);
    try {
      return await (await parts()).service.blobChunk(String(b["sha256"]), typeof b["offset"] === "number" ? b["offset"] : 0, typeof b["length"] === "number" ? b["length"] : 147_456);
    } catch (error) {
      if (error instanceof BlobUnavailable) return failWith(kspError("E_NOT_FOUND", error.message, { sha256: error.sha256 }));
      throw error;
    }
  });
}
