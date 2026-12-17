// KAI-193 L1 (R1 M1, M21-C2 S4): applies one batch through the engine, with S4 armed in this main
// thread: the batch commits, then the process is SIGKILLed before any reaction runs.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { armFaults, openStorage } from "@kairos/storage";
import { captureSpecs } from "../../dist/sync/registry.js";
import { SYNC_HANDLER_MODULE } from "../../dist/sync/store.js";
import { SyncEngineImpl } from "../../dist/sync/engine.js";
import { memoryKeyStore } from "../../dist/sync/host-key.js";

const [support, batchFile] = process.argv.slice(2);
const storage = await openStorage({
  supportDir: support,
  lock: { path: join(support, "run", "kairosd.lock"), acquiredAt: Date.now() },
  appVersion: "test",
  handlerModules: [DOMAIN_HANDLER_MODULE, SYNC_HANDLER_MODULE],
  syncCapture: captureSpecs(),
});
armFaults(true);
const engine = new SyncEngineImpl({ storage, appVersion: "test", keyStore: memoryKeyStore(), pollMs: 3_600_000, pullEveryMs: 3_600_000, pruneEveryMs: 3_600_000 });
const reacted = [];
engine.onApplied("tasks", (_tx, change) => reacted.push(change.rowId));
await engine.applyChanges(JSON.parse(readFileSync(batchFile, "utf8")));
await storage.close();
process.stdout.write(JSON.stringify({ reacted: reacted.length }));
