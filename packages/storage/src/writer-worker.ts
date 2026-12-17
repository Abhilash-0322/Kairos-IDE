// The database writer worker (M5 section 3.1): the only read-write connection to kairos.db.
// It serves one request at a time, in arrival order, and never waits on anything outside SQLite.
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { StorageError, toStorageError } from "./errors.js";
import { armFaults } from "./faults.js";
import { backupName, backupTo } from "./migrations.js";
import { connectionCounts, openWriterDatabase, storagePaths } from "./open.js";
import type { WorkerData, WorkerEvent, WorkerReply, WriterRequest } from "./protocol.js";
import { readSettings } from "./settings.js";
import { type HandlerModule, Writer } from "./writer.js";

const port = parentPort!;
const options = workerData as WorkerData;
const post = (message: WorkerEvent | WorkerReply) => port.postMessage(message);

armFaults(options.faultPoints === true);

let writer: Writer;
let schemaVersion = 0;

async function handle(request: WriterRequest): Promise<unknown> {
  switch (request.call) {
    case "command":
      return writer.command(request.name, request.args, request.meta);
    case "apply":
      return writer.apply(request.name, request.args);
    case "operations.open":
      return writer.openOperations();
    case "health":
      return {
        settings: readSettings(writer.db),
        schemaVersion,
        lastCheckpointAt: writer.lastCheckpointAt,
        connections: { ...connectionCounts },
        platform: process.platform,
      };
    case "backup": {
      const { supportDir } = options;
      const dir = request.reason === "pre-migration" ? storagePaths(supportDir).backupDir
        : request.reason === "test" ? join(supportDir, "backups", "manual")
        : join(supportDir, "backups", request.reason); // KAI-110 lane 5: fq-import, fq-rehearsal
      return backupTo(writer.db, join(dir, backupName(schemaVersion, schemaVersion, new Date())));
    }
    case "close":
      writer.checkpoint("TRUNCATE");
      writer.db.close();
      return null;
    default:
      throw new StorageError("S_CONSTRAINT", `unknown call ${(request as { call: string }).call}`);
  }
}

try {
  const { db, report, capture } = await openWriterDatabase(options, (event, detail) => {
    const message: WorkerEvent = { type: "trace", event, at: Date.now() };
    if (detail !== undefined) {
      message.detail = detail;
    }
    post(message);
  });
  writer = new Writer(db, { capture });
  schemaVersion = report.schemaVersion;
  for (const specifier of options.handlerModules ?? []) {
    writer.register((await import(specifier)) as HandlerModule);
  }
  let chain: Promise<void> = Promise.resolve();
  port.on("message", (request: WriterRequest) => {
    chain = chain.then(async () => {
      try {
        post({ id: request.id, ok: true, value: await handle(request) });
      } catch (error) {
        post({ id: request.id, ok: false, error: toStorageError(error).toWire() });
      }
    });
  });
  post({ type: "ready", report });
} catch (error) {
  post({ type: "fatal", error: toStorageError(error).toWire() });
}
