// Shared fixtures for the analytics suites. `openAnalyticsStore` opens the real storage workers on
// a private support directory with the shipped migrations plus migrations/kairos-pending (this
// item's usage_events and status-marker SQL until KAI-021 numbers them at merge), and the domain,
// analytics, and test handler modules.
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ANALYTICS_HANDLER_MODULE } from "@kairos/analytics";
import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { DEFAULT_MIGRATIONS_DIR, openStorage } from "@kairos/storage";

export const PENDING_MIGRATIONS_DIR = fileURLToPath(new URL("../../../migrations/kairos-pending/", import.meta.url));
const TEST_MODULE = new URL("./fixtures/test-module.mjs", import.meta.url).href;

/** Shipped migrations, then each pending one numbered next in name order. Returns the directory. */
export function migrationsWithPending(dir) {
  const shipped = readdirSync(DEFAULT_MIGRATIONS_DIR).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  for (const f of shipped) copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(dir, f));
  const pending = existsSync(PENDING_MIGRATIONS_DIR) ? readdirSync(PENDING_MIGRATIONS_DIR).filter((f) => /^[a-z0-9][a-z0-9-]*\.sql$/.test(f)).sort() : [];
  pending.forEach((f, i) => copyFileSync(join(PENDING_MIGRATIONS_DIR, f), join(dir, `${String(shipped.length + i + 1).padStart(4, "0")}-${f}`)));
  return dir;
}

export async function openAnalyticsStore() {
  const dir = mkdtempSync(join(tmpdir(), "kairos-analytics-"));
  const migrationsDir = migrationsWithPending(mkdtempSync(join(tmpdir(), "kairos-analytics-migrations-")));
  const storage = await openStorage({
    supportDir: dir,
    lock: { path: join(dir, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "test",
    migrationsDir,
    handlerModules: [DOMAIN_HANDLER_MODULE, ANALYTICS_HANDLER_MODULE, TEST_MODULE],
  });
  return {
    storage,
    apply: async (name, args) => (await storage.apply(name, args)).result,
    query: (name, params = {}) => storage.query(name, params),
    all: (sql, ...params) => storage.query("test.all", { sql, params }),
    sql: (sql, ...params) => storage.apply("test.sql", { sql, params }),
    seed: async (opts) => (await storage.apply("test.seed", opts)).result,
    async close() {
      await storage.close();
      rmSync(dir, { recursive: true, force: true });
      rmSync(migrationsDir, { recursive: true, force: true });
    },
  };
}

/** A StatusView fixture (M8 section 8.5). */
export function view(state = "running", extra = {}) {
  return {
    state,
    activity: "known",
    source: "hook",
    channel: "codex:hook:PostToolUse",
    since: "2026-11-18T20:00:00.000Z",
    confirmed_at: "2026-11-18T20:00:05.000Z",
    stale: false,
    provider_state: null,
    corroboration: "not_required",
    ended: null,
    exit_code: null,
    completion: null,
    wait_reason: state === "waiting_input" ? "turn_end" : null,
    ...extra,
  };
}
