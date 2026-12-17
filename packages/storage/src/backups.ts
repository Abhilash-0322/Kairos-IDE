// M5 section 7.1 (outline 2.4, master plan P8): scheduled backups and their retention.
// Kept: 7 daily, 4 weekly, and every pre-migration and pre-upgrade copy, all under one size cap.
// The cap exists because Focus Queue grew 238 install backups (8.9 GB) beside 79 MB of tasks.
// Only the four managed folders are swept; manual, fq-import and fq-rehearsal copies belong to
// the flows that made them and are never deleted here.
import { closeSync, fsyncSync, openSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

/** Backup folders under `<support>/backups/` that the retention sweep owns. */
export const MANAGED_KINDS = ["daily", "weekly", "pre-migration", "pre-upgrade"] as const;
export type BackupKind = (typeof MANAGED_KINDS)[number];

export interface RetentionPolicy {
  daily: number;
  weekly: number;
  /** Total bytes of every managed copy. */
  capBytes: number;
}

/** Provisional `[MP]` defaults: counts from the master plan; the cap scales with the database. */
export const RETENTION_DEFAULTS = { daily: 7, weekly: 4, minCapBytes: 1024 ** 3, capDatabaseMultiple: 16 } as const;

/** The cap is the larger of 1 GiB and 16 times the live database, so a growing database never starves its own dailies. */
export function defaultPolicy(databaseBytes: number): RetentionPolicy {
  return {
    daily: RETENTION_DEFAULTS.daily,
    weekly: RETENTION_DEFAULTS.weekly,
    capBytes: Math.max(RETENTION_DEFAULTS.minCapBytes, RETENTION_DEFAULTS.capDatabaseMultiple * Math.max(databaseBytes, 0)),
  };
}

export interface BackupEntry {
  kind: BackupKind;
  path: string;
  name: string;
  bytes: number;
  /** Unix ms from the file name's UTC stamp, else the file's mtime. */
  takenAt: number;
}

const NAME = /^kairos-v\d+-to-v\d+-(\d{8}T\d{6}Z)\.db$/;

export function backupTakenAt(name: string): number | null {
  const stamp = NAME.exec(name)?.[1];
  if (!stamp) return null;
  const iso = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

/** Every managed backup file, newest first within each kind. Missing folders are empty. */
export function listBackups(supportDir: string): BackupEntry[] {
  const entries: BackupEntry[] = [];
  for (const kind of MANAGED_KINDS) {
    const dir = join(supportDir, "backups", kind);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const name of names) {
      if (!name.startsWith("kairos-") || !name.endsWith(".db")) continue;
      const path = join(dir, name);
      const info = statSync(path, { throwIfNoEntry: false });
      if (!info?.isFile()) continue;
      entries.push({ kind, path, name, bytes: info.size, takenAt: backupTakenAt(name) ?? info.mtimeMs });
    }
  }
  return entries.sort((a, b) => (a.kind === b.kind ? b.takenAt - a.takenAt || (a.name < b.name ? 1 : -1) : a.kind < b.kind ? -1 : 1));
}

export interface RetentionPlan {
  keep: BackupEntry[];
  remove: (BackupEntry & { why: "count" | "cap" })[];
  /** Bytes kept after the plan runs. */
  keptBytes: number;
  capBytes: number;
  /** True when even the protected newest copies exceed the cap; nothing more is deleted then. */
  overCap: boolean;
}

/**
 * Pure retention decision. Counts first: beyond 7 daily and 4 weekly, the oldest go. Then the cap:
 * the oldest pre-migration copies go first, then pre-upgrade, then weekly, then daily, but the newest
 * copy of each kind is never removed, so a restore point of every kind survives any cap.
 */
export function planRetention(entries: readonly BackupEntry[], policy: RetentionPolicy): RetentionPlan {
  const byKind = new Map<BackupKind, BackupEntry[]>(MANAGED_KINDS.map((kind) => [kind, []]));
  for (const entry of entries) byKind.get(entry.kind)!.push(entry);
  for (const list of byKind.values()) list.sort((a, b) => b.takenAt - a.takenAt || (a.name < b.name ? 1 : -1));
  const remove: RetentionPlan["remove"] = [];
  const limits: Partial<Record<BackupKind, number>> = { daily: policy.daily, weekly: policy.weekly };
  for (const [kind, limit] of Object.entries(limits) as [BackupKind, number][]) {
    const list = byKind.get(kind)!;
    for (const entry of list.splice(Math.max(limit, 1))) remove.push({ ...entry, why: "count" });
  }
  let kept = [...byKind.values()].flat().reduce((sum, entry) => sum + entry.bytes, 0);
  for (const kind of ["pre-migration", "pre-upgrade", "weekly", "daily"] as const) {
    const list = byKind.get(kind)!;
    while (kept > policy.capBytes && list.length > 1) {
      const oldest = list.pop()!;
      kept -= oldest.bytes;
      remove.push({ ...oldest, why: "cap" });
    }
  }
  const keep = MANAGED_KINDS.flatMap((kind) => byKind.get(kind)!);
  return { keep, remove, keptBytes: kept, capBytes: policy.capBytes, overCap: kept > policy.capBytes };
}

export interface SweepReport extends Omit<RetentionPlan, "keep" | "remove"> {
  kept: number;
  removed: { path: string; kind: BackupKind; bytes: number; why: "count" | "cap" }[];
  removedBytes: number;
  failed: { path: string; message: string }[];
}

function fsyncDir(dir: string): void {
  // Windows refuses to flush a folder (EPERM); NTFS journals the rename itself.
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Lists, plans, and deletes. A file that cannot be deleted is reported, never retried in a loop. */
export function sweepBackups(supportDir: string, policy: RetentionPolicy): SweepReport {
  const plan = planRetention(listBackups(supportDir), policy);
  const removed: SweepReport["removed"] = [];
  const failed: SweepReport["failed"] = [];
  const dirs = new Set<string>();
  for (const entry of plan.remove) {
    try {
      unlinkSync(entry.path);
      removed.push({ path: entry.path, kind: entry.kind, bytes: entry.bytes, why: entry.why });
      dirs.add(join(supportDir, "backups", entry.kind));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      failed.push({ path: entry.path, message: (error as Error).message });
    }
  }
  for (const dir of dirs) fsyncDir(dir);
  const keptBytes = plan.keptBytes + failed.reduce((sum, f) => sum + (plan.remove.find((r) => r.path === f.path)?.bytes ?? 0), 0);
  return {
    kept: plan.keep.length + failed.length,
    keptBytes,
    capBytes: plan.capBytes,
    overCap: keptBytes > plan.capBytes,
    removed,
    removedBytes: removed.reduce((sum, r) => sum + r.bytes, 0),
    failed,
  };
}

/** Newest copy of one kind, or null. */
export function newestBackup(supportDir: string, kind: BackupKind): BackupEntry | null {
  return listBackups(supportDir).find((entry) => entry.kind === kind) ?? null;
}
