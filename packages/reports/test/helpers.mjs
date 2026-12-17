// Opens the real storage workers on a private support directory with the shipped migrations
// (including 0015-reports) and the domain, reports, and test handler modules.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { REPORTS_HANDLER_MODULE } from "@kairos/reports";
import { openStorage } from "@kairos/storage";

const TEST_MODULE = new URL("./fixtures/test-module.mjs", import.meta.url).href;

export async function openReportsStore() {
  const dir = mkdtempSync(join(tmpdir(), "kairos-reports-"));
  const storage = await openStorage({
    supportDir: dir,
    lock: { path: join(dir, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "test",
    handlerModules: [DOMAIN_HANDLER_MODULE, REPORTS_HANDLER_MODULE, TEST_MODULE],
  });
  return {
    dir,
    storage,
    apply: async (name, args) => (await storage.apply(name, args)).result,
    query: (name, params = {}) => storage.query(name, params),
    all: (sql, ...params) => storage.query("test.all", { sql, params }),
    async close() {
      await storage.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
