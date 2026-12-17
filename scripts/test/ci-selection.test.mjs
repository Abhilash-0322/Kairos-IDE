import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { changedFiles, readWorkspaces, selectWorkspaces } from "../ci-selection.mjs";
import { desktopCargoEnv, parseQuickArgs, touchDesktopSources } from "../ci-quick.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const workspaces = readWorkspaces(root);
const selected = (files) => selectWorkspaces(workspaces, files).map((workspace) => workspace.name);

test("migration-only fixture selects storage and every known runtime consumer", () => {
  const names = selected(["migrations/kairos/9999-fixture.sql"]);
  for (const name of ["storage", "kairosd", "context", "conformance"]) assert.ok(names.includes(`@kairos/${name}`), name);
  assert.ok(!names.includes("@kairos/desktop"));
});

test("storage-only fixture includes undeclared context and conformance edges", () => {
  const names = selected(["packages/storage/src/index.ts"]);
  for (const name of ["storage", "kairosd", "context", "conformance"]) assert.ok(names.includes(`@kairos/${name}`), name);
});

test("conformance consumes context and kairosd even before manifest edges land", (t) => {
  // Use a deliberately undeclared graph, so a future manifest fix cannot mask
  // loss of either extra edge. Exercise transitive closure from storage too.
  const dir = mkdtempSync(join(tmpdir(), "kairos-extra-edges-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [path, name] of [["conformance", "conformance"], ["packages/context", "context"], ["services/kairosd", "kairosd"]]) {
    mkdirSync(join(dir, path), { recursive: true });
    writeFileSync(join(dir, path, "package.json"), JSON.stringify({ name: `@kairos/${name}` }));
  }
  const graph = readWorkspaces(dir);
  for (const file of ["packages/context/src/index.ts", "services/kairosd/src/main.ts"]) {
    const result = selectWorkspaces(graph, [file]);
    const consumer = result.find((workspace) => workspace.name === "@kairos/conformance");
    assert.ok(consumer, file);
    assert.ok(consumer.reasons.some((reason) => reason.startsWith("depends on ")));
    assert.ok(selected([file]).includes("@kairos/conformance"), "real extra-edges table");
  }
});

test("domain reaches conformance and declared dependents transitively", () => {
  const names = selected(["packages/domain/src/index.ts"]);
  for (const name of ["domain", "kairosd", "providers", "desktop", "conformance"]) assert.ok(names.includes(`@kairos/${name}`), name);
});

test("relative packaging/host imports and shared result-schema imports reach their test consumers", () => {
  for (const file of ["apps/desktop/src/renderer/App.tsx", "services/kairos-pty/src/main.ts"]) {
    assert.ok(selected([file]).includes("@kairos/conformance"), file);
  }
  assert.ok(selected(["benchmarks/result-schema/validate.mjs"]).includes("scripts"));
});

test("shared configs and root manifest/lock select all workspaces", () => {
  for (const path of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json", "tsconfig.json", "tsconfig.typecheck.json"]) {
    assert.equal(selected([path]).length, workspaces.length, path);
  }
});

test("one workspace, scripts, and documentation fixtures remain narrow", () => {
  // A leaf workspace (nothing depends on it). packages/remote stopped being one when kairosd took it as a dependency (KAI-094),
  // and packages/reports when kairosd took it for M11 (KAI-117), and packages/library when kairosd took it
  // for M7 (KAI-115). No package under packages/ is a leaf now, so the example is a leaf service.
  assert.deepEqual(selected(["services/kairos-term/main.mjs"]), ["@kairos/kairos-term"]);
  assert.deepEqual(selected(["scripts/ci-local.mjs"]), ["scripts"]);
  assert.deepEqual(selected(["docs/developer-guide.md"]), []);
});

test("argument parsing accepts pnpm separators and rejects missing base/reason-like flags", () => {
  assert.deepEqual(parseQuickArgs(["--", "--base", "HEAD", "--plan"]).base, "HEAD");
  assert.deepEqual(parseQuickArgs(["--max-wait", "1", "--no-wait"]).guardArgs, ["--max-wait", "1", "--no-wait"]);
  for (const args of [["--base"], ["--base", "--plan"], ["--unknown"], ["--max-wait", "-1"]]) assert.throws(() => parseQuickArgs(args));
});

test("git fixture includes committed, staged, unstaged, untracked, deletion and rename paths without edits", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kairos-selection-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  const put = (path, value) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), value); };
  git("init", "-q");
  git("config", "user.email", "fixture@example.invalid"); git("config", "user.name", "Fixture");
  put("packages/remote/old.txt", "old"); put("packages/storage/deleted.txt", "deleted");
  git("add", "."); git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD").trim();
  put("services/kairos-pty/rust/new.rs", "// Rust change"); git("add", "."); git("commit", "-qm", "Rust");
  mkdirSync(join(dir, "packages/context"), { recursive: true });
  git("mv", "packages/remote/old.txt", "packages/context/renamed.txt");
  rmSync(join(dir, "packages/storage/deleted.txt"));
  put("scripts/new.mjs", "// untracked");
  const before = git("status", "--porcelain=v1");
  const diff = changedFiles(dir, base);
  assert.deepEqual(diff.files, ["packages/context/renamed.txt", "packages/remote/old.txt", "packages/storage/deleted.txt", "scripts/new.mjs", "services/kairos-pty/rust/new.rs"]);
  assert.equal(diff.rust, true);
  assert.equal(git("status", "--porcelain=v1"), before);
});

test("desktop Rust flag follows apps/desktop/src-tauri and is independent of the kairos-pty flag", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kairos-selection-desktop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  const put = (path, value) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), value); };
  git("init", "-q");
  git("config", "user.email", "fixture@example.invalid"); git("config", "user.name", "Fixture");
  put("packages/remote/a.txt", "a"); git("add", "."); git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD").trim();
  assert.deepEqual([changedFiles(dir, base).desktopRust, changedFiles(dir, base).rust], [false, false]);
  put("apps/desktop/src-tauri/src/lib.rs", "// desktop"); 
  let diff = changedFiles(dir, base);
  assert.deepEqual([diff.desktopRust, diff.rust], [true, false]);
  put("apps/desktop/src/renderer/App.tsx", "// renderer only");
  rmSync(join(dir, "apps/desktop/src-tauri"), { recursive: true });
  diff = changedFiles(dir, base);
  assert.deepEqual([diff.desktopRust, diff.rust], [false, false]);
  put("services/kairos-pty/rust/new.rs", "// pty");
  diff = changedFiles(dir, base);
  assert.deepEqual([diff.desktopRust, diff.rust], [false, true]);
});

test("desktop Rust step shares a target directory, honoring a caller's value; kairos-pty's env is untouched", () => {
  const base = { PATH: "/bin" };
  assert.equal(desktopCargoEnv(base, undefined).CARGO_TARGET_DIR, join(homedir(), "Library/Caches/kairos/cargo-target-tauri"));
  assert.equal(desktopCargoEnv(base, "/x/target").CARGO_TARGET_DIR, "/x/target");
  assert.equal(desktopCargoEnv(base, undefined).PATH, "/bin");
  assert.equal("CARGO_TARGET_DIR" in base, false);
});

test("desktop sources are marked newer than the shared target, skipping target and gen", () => {
  const dir = mkdtempSync(join(tmpdir(), "kairos-touch-"));
  try {
    const old = new Date("2020-01-01T00:00:00Z");
    for (const file of ["Cargo.toml", "src/lib.rs", "capabilities/workbench.json", "target/debug/x", "gen/schemas/s.json"]) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), "x");
      utimesSync(join(dir, file), old, old);
    }
    const now = new Date("2030-01-01T00:00:00Z");
    assert.equal(touchDesktopSources(dir, now), 3);
    assert.equal(statSync(join(dir, "src/lib.rs")).mtimeMs, now.getTime());
    assert.equal(statSync(join(dir, "target/debug/x")).mtimeMs, old.getTime());
    assert.equal(statSync(join(dir, "gen/schemas/s.json")).mtimeMs, old.getTime());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
