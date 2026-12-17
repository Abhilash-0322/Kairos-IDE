// M5-C9 static half: 0 imports of better-sqlite3 outside packages/storage and M1's lock module.
// A repository scan stands in for the lint rule until KAI-021 applies the proposed
// .oxlintrc.json override (KAI032-AP3). The runtime half (one read-write connection) is in
// writer.test.mjs and the conformance suite.
// Also SC4: nothing in packages/storage imports packages/ksp before KAI-033 merges.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;

/** Files that may import better-sqlite3, each with its reason. */
const ALLOWED = [
  { pattern: /^packages\/storage\//, reason: "M5 owns the database worker" },
  // M5-C9 exempts it by name: "0 imports of better-sqlite3 outside `packages/storage` and M1's
  // lock module". M1 section 3 takes the singleton lock with its own better-sqlite3 handle on
  // run/kairosd.lock, never kairos.db. Exactly one file, services/kairosd/src/lock.ts (KAI-033
  // moved the lock there from state.ts); this entry and the .oxlintrc.json packages/storage
  // override name it together.
  { pattern: /^services\/kairosd\/src\/lock\.ts$/, reason: "M1's lock module (M5-C9 exemption)" },
  { pattern: /^conformance\/packaging\/stubs\/kairosd\.mjs$/, reason: "Phase 0 packaging probe; opens only :memory:, never kairos.db" },
  { pattern: /^scripts\/test\/boundary-fixtures\//, reason: "lint negative and positive controls" },
];

const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)["'`]([^"'`]+)["'`]|createRequire\([^)]*\)\s*\(([^)]*)\)/g;

export function sqliteImports(text) {
  const hits = [];
  for (const match of text.matchAll(IMPORT)) {
    const specifier = match[1] ?? match[2] ?? "";
    if (/better-sqlite3|better_sqlite3/.test(specifier)) hits.push(specifier.trim());
  }
  return hits;
}

const tracked = () =>
  execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: repoRoot, encoding: "utf8" })
    .split("\n")
    .filter((path) => SOURCE.test(path));

test("no file outside packages/storage imports better-sqlite3 (M5-C9)", () => {
  const violations = [];
  for (const path of tracked()) {
    if (ALLOWED.some((a) => a.pattern.test(path))) continue;
    const hits = sqliteImports(readFileSync(join(repoRoot, path), "utf8"));
    if (hits.length > 0) violations.push(`${path}: ${hits.join(", ")}`);
  }
  assert.deepEqual(violations, []);
});

test("the allowlist admits only M1's lock module outside packages/storage and the probes", () => {
  // Every tracked services/ file the allowlist admits: exactly the one lock module.
  const admitted = tracked().filter((path) => path.startsWith("services/") && ALLOWED.some((a) => a.pattern.test(path)));
  assert.deepEqual(admitted, ["services/kairosd/src/lock.ts"]);
  // Near misses stay outside it: siblings, nested copies, other services, other extensions.
  for (const near of [
    "services/kairosd/src/main.ts",
    "services/kairosd/src/state.ts",
    "services/kairosd/src/lock.test.ts",
    "services/kairosd/src/lock.tsx",
    "services/kairosd/src/lock/lock.ts",
    "services/kairosd/test/lock.test.mjs",
    "services/kairos-pty/src/lock.ts",
    "apps/desktop/services/kairosd/src/lock.ts",
  ]) {
    assert.ok(!ALLOWED.some((a) => a.pattern.test(near)), `${near} must not be allowlisted`);
  }
  // The lint override names the same single file and nothing else outside packages/storage.
  const lint = JSON.parse(readFileSync(join(repoRoot, ".oxlintrc.json"), "utf8"));
  const storage = lint.overrides.find((o) => o.files.includes("packages/storage/**"));
  assert.deepEqual(storage.files, ["packages/storage/**", "services/kairosd/src/lock.ts"]);
});

test("negative control: the scanner catches every import form", () => {
  for (const source of [
    'import Database from "better-sqlite3";',
    "const D = require('better-sqlite3');",
    'const D = await import("better-sqlite3");',
    'import type { Database } from "better-sqlite3";',
    'export { default } from "better-sqlite3";',
    'const D = createRequire(import.meta.url)(path.join(rt, "native", "better-sqlite3"));',
  ]) {
    assert.equal(sqliteImports(source).length, 1, source);
  }
  assert.equal(sqliteImports('import { x } from "@kairos/storage"; // better-sqlite3 lives there').length, 0);
});

test("packages/storage imports nothing from packages/ksp (outline 1.2, WP-1)", () => {
  const offenders = tracked()
    .filter((path) => path.startsWith("packages/storage/") && path !== "packages/storage/test/boundary.test.mjs")
    .filter((path) => /["'`](?:@kairos\/ksp(?:\/[^"'`]*)?|[./]*\/ksp\/[^"'`]*)["'`]/.test(readFileSync(join(repoRoot, path), "utf8")));
  assert.deepEqual(offenders, []);
  const manifest = JSON.parse(readFileSync(join(repoRoot, "packages/storage/package.json"), "utf8"));
  assert.ok(!Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).includes("@kairos/ksp"));
});
