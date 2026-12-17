// Outline 2.4 (P8, KAI-058/KAI-060): scheduled backups, retention under a size cap, the
// pre-upgrade copy, and restore with a restore report. The retention fixture is Focus Queue's
// anti-pattern: 238 install backups totalling 8.9 GB beside a 79 MB database (sparse files, so
// no real disk is used). Temp support directories only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { APPLICATION_ID, checkDatabaseFile, defaultPolicy, listBackups, openStorage, planRetention, restoreDatabase, storagePaths, sweepBackups } from "@kairos/storage";
import { HANDLERS, SHIPPED_VERSION, lock, meta, sha256File, tempSupport, writeUpgradeMigrations } from "./helpers.mjs";

/** KAI-187: every database carries the built-in All project (migration 0023), beside the ones a test creates. */
const BUILT_IN_PROJECTS = 1;

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 1);
const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

function support(t) {
  const s = tempSupport("kairos-p8-");
  t.after(s.cleanup);
  return s.dir;
}

/** A sparse file of `bytes` logical size named like a real backup taken at `at`. */
function fakeBackup(dir, kind, at, bytes, version = 13) {
  const folder = join(dir, "backups", kind);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, `kairos-v${version}-to-v${version}-${stamp(at)}.db`);
  closeSync(openSync(path, "w"));
  truncateSync(path, bytes);
  return path;
}

const open = (dir, appVersion = "test", extra = {}) => openStorage({ supportDir: dir, lock: lock(dir), appVersion, handlerModules: [HANDLERS], ...extra });
const createProject = (storage, name) => { const args = { id: randomUUID(), name }; return storage.command("project.create", args, meta("project.create", args)); };

test("retention: counts keep the newest 7 daily and 4 weekly; the cap evicts oldest pre-migration first and never a kind's newest", () => {
  const entries = [];
  for (let i = 0; i < 10; i += 1) entries.push({ kind: "daily", path: `d${i}`, name: `d${i}`, bytes: 10, takenAt: T0 + i * DAY });
  for (let i = 0; i < 6; i += 1) entries.push({ kind: "weekly", path: `w${i}`, name: `w${i}`, bytes: 10, takenAt: T0 + i * 7 * DAY });
  for (let i = 0; i < 5; i += 1) entries.push({ kind: "pre-migration", path: `m${i}`, name: `m${i}`, bytes: 100, takenAt: T0 + i * DAY });
  const plan = planRetention(entries, { daily: 7, weekly: 4, capBytes: 310 });
  const removed = (kind) => plan.remove.filter((r) => r.kind === kind).map((r) => r.path).sort();
  assert.deepEqual(removed("daily"), ["d0", "d1", "d2"]);
  assert.deepEqual(removed("weekly"), ["w0", "w1"]);
  // 110 bytes of dated copies + 500 of pre-migration; the cap (310) keeps the newest two.
  assert.deepEqual(removed("pre-migration"), ["m0", "m1", "m2"]);
  assert.equal(plan.keptBytes, 310); assert.equal(plan.overCap, false);
  // When the protected newest copies alone exceed the cap, nothing more goes and overCap says so.
  const tight = planRetention(entries, { daily: 7, weekly: 4, capBytes: 50 });
  for (const kind of ["daily", "weekly", "pre-migration"]) {
    const newest = entries.filter((e) => e.kind === kind).sort((a, b) => b.takenAt - a.takenAt)[0];
    assert.ok(tight.keep.some((k) => k.path === newest.path), `newest ${kind} is kept`);
  }
  assert.equal(tight.overCap, true);
});

test("retention cap enforced on the 238-backup / 8.9 GB anti-pattern; other folders are never touched", (t) => {
  const dir = support(t);
  const DB = 79 * 1024 * 1024;
  const PER = Math.floor(8.9e9 / 238);
  for (let i = 0; i < 238; i += 1) fakeBackup(dir, "pre-migration", T0 + i * DAY, PER);
  for (let i = 0; i < 30; i += 1) fakeBackup(dir, "daily", T0 + 200 * DAY + i * DAY, DB);
  for (let i = 0; i < 10; i += 1) fakeBackup(dir, "weekly", T0 + 160 * DAY + i * 7 * DAY, DB);
  const manual = fakeBackup(dir, "manual", T0, PER);
  const imported = fakeBackup(dir, "fq-import", T0, PER);
  const before = listBackups(dir);
  const total = before.reduce((sum, e) => sum + e.bytes, 0);
  assert.equal(before.length, 278); assert.ok(total > 8.9e9);
  const policy = defaultPolicy(DB);
  const report = sweepBackups(dir, policy);
  const after = listBackups(dir);
  const bytes = after.reduce((sum, e) => sum + e.bytes, 0);
  const count = (kind) => after.filter((e) => e.kind === kind).length;
  t.diagnostic(`P8 retention ${JSON.stringify({ before: before.length, beforeBytes: total, after: after.length, afterBytes: bytes, capBytes: policy.capBytes, daily: count("daily"), weekly: count("weekly"), preMigration: count("pre-migration"), removed: report.removed.length })}`);
  assert.ok(bytes <= policy.capBytes, `kept ${bytes} B under the ${policy.capBytes} B cap`);
  assert.equal(report.overCap, false); assert.deepEqual(report.failed, []);
  assert.equal(count("daily"), 7); assert.equal(count("weekly"), 4);
  assert.ok(count("pre-migration") >= 1);
  assert.equal(report.removedBytes + report.keptBytes, total);
  // The newest pre-migration copy is the one kept first.
  const newestMigration = before.filter((e) => e.kind === "pre-migration").sort((a, b) => b.takenAt - a.takenAt)[0];
  assert.ok(existsSync(newestMigration.path));
  assert.ok(existsSync(manual) && existsSync(imported), "manual and fq-import copies are not swept");
  // A second sweep is a no-op.
  assert.equal(sweepBackups(dir, policy).removed.length, 0);
});

test("a daily backup is an online copy that passes integrity_check and sits in backups/daily", async (t) => {
  const dir = support(t);
  const storage = await open(dir);
  try {
    await createProject(storage, "before daily");
    const copy = await storage.backup("daily");
    assert.ok(copy.path.startsWith(join(dir, "backups", "daily")));
    const check = checkDatabaseFile(copy.path);
    assert.deepEqual(check.integrity, ["ok"]); assert.equal(check.foreignKeyViolations, 0); assert.equal(check.applicationId, APPLICATION_ID);
    assert.equal(check.schemaVersion, SHIPPED_VERSION);
    assert.deepEqual(listBackups(dir).map((e) => e.kind), ["daily"]);
  } finally {
    await storage.close();
  }
});

test("a different build opening the database takes one pre-upgrade copy before writing; the same build takes none", async (t) => {
  const dir = support(t);
  let storage = await open(dir, "build-a");
  await createProject(storage, "made by build-a");
  await storage.close();
  storage = await open(dir, "build-a"); await storage.close();
  assert.equal(listBackups(dir).length, 0, "same build: no copy");
  storage = await open(dir, "build-b"); await storage.close();
  const copies = listBackups(dir).filter((e) => e.kind === "pre-upgrade");
  assert.equal(copies.length, 1);
  assert.deepEqual(checkDatabaseFile(copies[0].path).integrity, ["ok"]);
  const db = new Database(copies[0].path, { readonly: true });
  try { assert.equal(db.prepare("SELECT count(*) FROM projects").pluck().get(), 1 + BUILT_IN_PROJECTS); } finally { db.close(); }
  storage = await open(dir, "build-b"); await storage.close();
  assert.equal(listBackups(dir).filter((e) => e.kind === "pre-upgrade").length, 1, "the new build is now the last opener");
});

/** A populated database with a daily backup taken after 3 projects and 2 more projects after it. */
async function drillFixture(t) {
  const dir = support(t);
  const storage = await open(dir);
  for (const name of ["one", "two", "three"]) await createProject(storage, name);
  const backup = await storage.backup("daily");
  for (const name of ["four", "five"]) await createProject(storage, name);
  await storage.close();
  return { dir, backup: backup.path, db: storagePaths(dir).dbPath };
}

function corrupt(path) {
  const fd = openSync(path, "r+");
  try { writeSync(fd, Buffer.alloc(4096, 0xab), 0, 4096, 4096); } finally { closeSync(fd); }
}

test("restore drill: a corrupted live database is replaced by the backup, checked in full, and reported; the original is preserved", async (t) => {
  const { dir, backup, db } = await drillFixture(t);
  corrupt(db);
  const damaged = sha256File(db);
  const report = await restoreDatabase({ supportDir: dir, backupPath: backup, lock: lock(dir), appVersion: "test" });
  t.diagnostic(`P8 restore ${JSON.stringify({ outcome: report.outcome, integrity: report.restored?.integrity, fk: report.restored?.foreignKeyViolations, projects: report.restored?.tables.projects, preserved: Boolean(report.preserved) })}`);
  assert.equal(report.outcome, "restored", report.reason ?? "");
  assert.deepEqual(report.restored.integrity, ["ok"]); assert.equal(report.restored.foreignKeyViolations, 0);
  assert.equal(report.restored.tables.projects, 3 + BUILT_IN_PROJECTS, "state as of the backup");
  assert.equal(report.restored.tables.events, 3); assert.equal(report.restored.tables.command_receipts, 3);
  assert.equal(sha256File(join(report.preserved, "kairos.db")), damaged, "the damaged original is kept for diagnostics");
  assert.equal(statSync(report.reportPath).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(report.reportPath, "utf8")).outcome, "restored");
  assert.equal(statSync(db).mode & 0o777, 0o600);
  // The restored database opens through the ordinary path and takes writes.
  const storage = await open(dir);
  try {
    assert.equal(await storage.query("count", { table: "projects" }), 3 + BUILT_IN_PROJECTS);
    await createProject(storage, "after restore");
    assert.equal(await storage.query("count", { table: "projects" }), 4 + BUILT_IN_PROJECTS);
  } finally {
    await storage.close();
  }
});

test("restore refuses a damaged, foreign or newer backup and leaves the live database untouched", async (t) => {
  const { dir, backup, db } = await drillFixture(t);
  const live = sha256File(db);
  const scratch = mkdtempSync(join(tmpdir(), "kairos-p8-bad-")); t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const damaged = join(scratch, "damaged.db"); copyFileSync(backup, damaged); corrupt(damaged);
  const foreign = join(scratch, "foreign.db"); const other = new Database(foreign); other.exec("CREATE TABLE t (x)"); other.close();
  const newer = join(scratch, "newer.db"); copyFileSync(backup, newer);
  const w = new Database(newer); w.prepare("INSERT INTO schema_migrations (version, name, checksum, applied_at, app_version) VALUES (?, 'future', 'c', 1, 'future')").run(SHIPPED_VERSION + 50); w.close();
  const missing = join(scratch, "missing.db");
  for (const [path, why] of [[damaged, /integrity|could not be opened/], [foreign, /application_id/], [newer, /newer than this build/], [missing, /not a regular file/]]) {
    const report = await restoreDatabase({ supportDir: dir, backupPath: path, lock: lock(dir), appVersion: "test" });
    assert.equal(report.outcome, "refused"); assert.match(report.reason, why);
    assert.equal(report.preserved, null); assert.ok(existsSync(report.reportPath));
    assert.equal(sha256File(db), live, "live database unchanged");
  }
  assert.equal(readdirSync(join(dir, "data")).some((name) => name.startsWith("pre-restore-")), false);
});

test("a failure after the swap rolls back to the original database", async (t) => {
  const { dir, backup, db } = await drillFixture(t);
  const live = sha256File(db);
  const report = await restoreDatabase({ supportDir: dir, backupPath: backup, lock: lock(dir), appVersion: "test", afterSwap() { throw new Error("injected after swap"); } });
  assert.equal(report.outcome, "rolled-back"); assert.match(report.reason, /injected after swap/);
  assert.equal(sha256File(db), live);
  assert.ok(readdirSync(join(dir, "data")).some((name) => name.startsWith("failed-restore-")));
  const storage = await open(dir);
  try { assert.equal(await storage.query("count", { table: "projects" }), 5 + BUILT_IN_PROJECTS); } finally { await storage.close(); }
});

test("an older backup migrates forward during restore, behind its own pre-migration copy", async (t) => {
  const { dir, backup } = await drillFixture(t);
  const migrations = mkdtempSync(join(tmpdir(), "kairos-p8-mig-")); t.after(() => rmSync(migrations, { recursive: true, force: true }));
  writeUpgradeMigrations(migrations, 1);
  const report = await restoreDatabase({ supportDir: dir, backupPath: backup, lock: lock(dir), appVersion: "test-next", migrationsDir: migrations });
  assert.equal(report.outcome, "restored", report.reason ?? "");
  assert.equal(report.restored.migratedFrom, SHIPPED_VERSION); assert.equal(report.restored.schemaVersion, SHIPPED_VERSION + 1);
  assert.ok(listBackups(dir).some((e) => e.kind === "pre-migration"));
});
