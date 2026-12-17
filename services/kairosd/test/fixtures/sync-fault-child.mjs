// KAI-193 L1 (M21-C2): applies one sync batch through the real storage workers with fault points
// armed. KAIROS_FAULT=S<n>:<nth> SIGKILLs this process inside the apply transaction.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { openStorage } from "@kairos/storage";
import { captureSpecs } from "../../dist/sync/registry.js";
import { SYNC_HANDLER_MODULE } from "../../dist/sync/store.js";

const [support, batchFile] = process.argv.slice(2);
const storage = await openStorage({
  supportDir: support,
  lock: { path: join(support, "run", "kairosd.lock"), acquiredAt: Date.now() },
  appVersion: "test",
  handlerModules: [DOMAIN_HANDLER_MODULE, SYNC_HANDLER_MODULE],
  syncCapture: captureSpecs(),
  faultPoints: true,
});
const changes = JSON.parse(readFileSync(batchFile, "utf8"));
const out = await storage.apply("sync.apply", { changes });
await storage.close();
process.stdout.write(JSON.stringify({ stored: out.result.stored }));
