// Outline 2.4 (P8): kairosd's backup schedule and the offline restore command.
//
// Schedule: once kairosd is ready (after a short delay, so startup is never slowed), and every hour
// after, a daily online backup is taken when the newest one is 24 hours old, and a weekly one when the
// newest weekly is 7 days old. Each tick ends with the retention sweep (M5 section 7.1). A failure is
// traced and retried at the next tick; it never stops the daemon.
//
// Restore: `kairosd restore --from <backup> [--support <dir>]` takes M1's singleton lock itself, so
// it refuses while a kairosd runs (that lock is the writer fence), then runs storage's restore and
// prints the restore report. Under launchd, stop the job first (`launchctl bootout`), then restore.
import { statSync } from "node:fs";
import { defaultPolicy, newestBackup, restoreDatabase, storagePaths, sweepBackups, type BackupResult, type RestoreReport, type ScheduledBackupReason, type SweepReport } from "@kairos/storage";
import { acquireSingletonLock } from "./lock.js";
import { ensurePrivateDir } from "./files.js";
import { layoutFor } from "./paths.js";

const HOUR = 3_600_000;
export const BACKUP_SCHEDULE = { firstDelayMs: 5 * 60_000, intervalMs: HOUR, dailyAgeMs: 24 * HOUR, weeklyAgeMs: 7 * 24 * HOUR } as const;

export interface BackupTick {
  taken: { reason: ScheduledBackupReason; path: string; bytes: number }[];
  sweep: SweepReport | null;
}

export interface BackupScheduleOptions {
  support: string;
  storage: { backup(reason: ScheduledBackupReason): Promise<BackupResult> };
  trace: (event: string, fields: object) => void;
  /**
   * Decision D1 (2026-12-02, option A): events, receipts and operations are never pruned in the MVP.
   * Each tick traces their row counts and the database and WAL sizes as storage.growth, so growth
   * is visible before retention windows are set (M5 section 6.6).
   */
  growth?: () => Promise<Record<string, number>>;
  /** Whether the daemon still accepts work; a tick is skipped once it is stopping. */
  live: () => boolean;
  now?: () => number;
  firstDelayMs?: number;
  intervalMs?: number;
}

export function startBackupSchedule(options: BackupScheduleOptions): { tick(): Promise<BackupTick>; stop(): void } {
  const now = options.now ?? Date.now;
  let running: Promise<BackupTick> | null = null;
  let stopped = false;
  const due = (reason: ScheduledBackupReason, ageMs: number): boolean => {
    const newest = newestBackup(options.support, reason);
    return newest === null || now() - newest.takenAt >= ageMs;
  };
  async function once(): Promise<BackupTick> {
    const result: BackupTick = { taken: [], sweep: null };
    for (const [reason, age] of [["daily", BACKUP_SCHEDULE.dailyAgeMs], ["weekly", BACKUP_SCHEDULE.weeklyAgeMs]] as const) {
      if (stopped || !options.live() || !due(reason, age)) continue;
      const copy = await options.storage.backup(reason);
      result.taken.push({ reason, path: copy.path, bytes: copy.bytes });
      options.trace("backup.taken", { reason, path: copy.path, bytes: copy.bytes, sha256: copy.sha256 });
    }
    const { dbPath } = storagePaths(options.support);
    const policy = defaultPolicy(statSync(dbPath, { throwIfNoEntry: false })?.size ?? 0);
    result.sweep = sweepBackups(options.support, policy);
    const { removed, failed, keptBytes, capBytes, overCap } = result.sweep;
    if (removed.length > 0 || failed.length > 0 || overCap) {
      options.trace(overCap || failed.length > 0 ? "attention.backup_retention" : "backup.swept", { removed: removed.length, removed_bytes: result.sweep.removedBytes, kept_bytes: keptBytes, cap_bytes: capBytes, over_cap: overCap, failed: failed.length });
    }
    if (options.growth !== undefined && !stopped) {
      const rows = await options.growth();
      const size = (path: string): number => statSync(path, { throwIfNoEntry: false })?.size ?? 0;
      options.trace("storage.growth", { ...rows, db_bytes: size(dbPath), wal_bytes: size(`${dbPath}-wal`) });
    }
    return result;
  }
  const tick = (): Promise<BackupTick> => {
    if (running !== null) return running;
    running = once()
      .catch((error: unknown) => {
        options.trace("attention.backup_failed", { message: (error as Error).message.slice(0, 300) });
        return { taken: [], sweep: null };
      })
      .finally(() => {
        running = null;
      });
    return running;
  };
  const first = setTimeout(() => void tick(), options.firstDelayMs ?? BACKUP_SCHEDULE.firstDelayMs);
  first.unref();
  const every = setInterval(() => void tick(), options.intervalMs ?? BACKUP_SCHEDULE.intervalMs);
  every.unref();
  return {
    tick,
    stop() {
      stopped = true;
      clearTimeout(first);
      clearInterval(every);
    },
  };
}

/** `kairosd restore`: the writer fence is the singleton lock, taken here and held to the end. */
export async function runRestore(options: { support: string; from: string; appVersion: string; migrationsDir?: string }): Promise<RestoreReport> {
  const layout = layoutFor(options.support);
  ensurePrivateDir(layout.run);
  const lock = acquireSingletonLock(layout.lock);
  try {
    return await restoreDatabase({
      supportDir: options.support,
      backupPath: options.from,
      lock: { path: layout.lock, acquiredAt: Date.now() },
      appVersion: options.appVersion,
      ...(options.migrationsDir === undefined ? {} : { migrationsDir: options.migrationsDir }),
    });
  } finally {
    lock.release();
  }
}
