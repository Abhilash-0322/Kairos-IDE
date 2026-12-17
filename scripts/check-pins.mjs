// Enforces SC3 and SC13: exact dependency pins, a frozen toolchain, immutable
// runner images and actions, and no lane that can fail silently.
// Usage: node scripts/check-pins.mjs [repo-root]
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SKIP = new Set(["node_modules", "dist", "dist-renderer", "target", ".git", ".worktrees", "fixtures"]);
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

function find(dir, name, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP.has(entry.name)) {
        find(join(dir, entry.name), name, found);
      }
    } else if (entry.name === name) {
      found.push(join(dir, entry.name));
    }
  }
  return found;
}

function checkManifest(root, file, errors) {
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  const where = relative(root, file);
  for (const field of DEPENDENCY_FIELDS) {
    for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
      if (spec !== "workspace:*" && !EXACT_VERSION.test(spec)) {
        errors.push(`${where}: ${field}.${name} is "${spec}", expected an exact version`);
      }
    }
  }
}

function checkRootToolchain(root, errors) {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  if (!/^pnpm@\d+\.\d+\.\d+$/.test(manifest.packageManager ?? "")) {
    errors.push(`package.json: packageManager "${manifest.packageManager}" is not an exact pnpm version`);
  }
  const node = manifest.devEngines?.runtime?.version ?? "";
  if (!EXACT_VERSION.test(node)) {
    errors.push(`package.json: devEngines.runtime.version "${node}" is not an exact Node version`);
  }
  if (!existsSync(join(root, "pnpm-lock.yaml"))) {
    errors.push("pnpm-lock.yaml is missing");
  }
  // pnpm writes this list by itself when a new install meets its release-age
  // hold, so a too-new dependency can slip in unreviewed. Pin an older version.
  const workspace = join(root, "pnpm-workspace.yaml");
  if (existsSync(workspace) && /^minimumReleaseAgeExclude\s*:/m.test(readFileSync(workspace, "utf8"))) {
    errors.push("pnpm-workspace.yaml: minimumReleaseAgeExclude bypasses the release-age hold");
  }
}

const DESKTOP_CRATE = "apps/desktop/src-tauri";
const DEPENDENCY_TABLE = /^\[(?:workspace\.|target\.[^\]]+\.)?(?:dev-|build-)?dependencies(?:\.([\w-]+))?\]$/;

// Every dependency a manifest declares: [dependencies], [dev-dependencies],
// [build-dependencies], target and workspace tables, and `[dependencies.name]`.
function manifestDependencies(text) {
  const found = [];
  let table = null;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/(^|\s)#.*$/, "").trim();
    if (line.startsWith("[")) {
      const match = DEPENDENCY_TABLE.exec(line);
      table = match ? { name: match[1] ?? null, spec: "", local: false } : null;
      if (table?.name) found.push({ name: table.name, table });
    } else if (table && line) {
      if (table.name) {
        const version = /^version\s*=\s*(.+)$/.exec(line);
        if (version) table.spec = version[1];
        if (/^(path|workspace)\s*=/.test(line)) table.local = true;
      } else {
        const spec = /^([\w-]+)\s*=\s*(.+)$/.exec(line);
        if (spec) found.push({ name: spec[1], table: { spec: spec[2], local: /\b(path\s*=|workspace\s*=\s*true)/.test(spec[2]) } });
      }
    }
  }
  return found.filter(({ table: t }) => !t.local).map(({ name, table: t }) => ({ name, spec: t.spec.trim() }));
}

function lockedVersions(text) {
  const versions = new Map();
  for (const block of text.split("[[package]]").slice(1)) {
    const name = /^name = "([^"]+)"/m.exec(block)?.[1];
    const version = /^version = "([^"]+)"/m.exec(block)?.[1];
    if (name && version) versions.set(name, [...(versions.get(name) ?? []), version]);
  }
  return versions;
}

// The lockfile a manifest resolves against: the nearest Cargo.lock above it.
function nearestLockfile(root, file) {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "Cargo.lock"))) return join(dir, "Cargo.lock");
    if (resolve(dir) === resolve(root)) return null;
  }
}

function checkRust(root, errors) {
  const toolchain = readFileSync(join(root, "rust-toolchain.toml"), "utf8");
  if (!/^channel = "\d+\.\d+\.\d+"$/m.test(toolchain)) {
    errors.push("rust-toolchain.toml: channel is not an exact Rust version");
  }
  if (!existsSync(join(root, "Cargo.lock"))) {
    errors.push("Cargo.lock is missing");
  }
  // The desktop crate owns its own workspace and lockfile. Until its manifest
  // exists (KAI-077) there is nothing to check; once it does, it needs a lock.
  if (existsSync(join(root, DESKTOP_CRATE, "Cargo.toml")) && !existsSync(join(root, DESKTOP_CRATE, "Cargo.lock"))) {
    errors.push(`${DESKTOP_CRATE}/Cargo.lock is missing`);
  }
  for (const file of find(root, "Cargo.toml")) {
    const where = relative(root, file);
    const lock = nearestLockfile(root, file);
    const locked = lock ? lockedVersions(readFileSync(lock, "utf8")) : null;
    for (const { name, spec } of manifestDependencies(readFileSync(file, "utf8"))) {
      const exact = /"=(\d+\.\d+\.\d+[^"]*)"/.exec(spec)?.[1];
      if (!exact) {
        errors.push(`${where}: ${name} is ${spec || "unversioned"}, expected "=x.y.z"`);
      } else if (locked && !(locked.get(name) ?? []).includes(exact)) {
        errors.push(`${where}: ${name} is pinned "=${exact}" but ${relative(root, lock)} locks ${(locked.get(name) ?? ["nothing"]).join(", ")}`);
      }
    }
  }
}

// Parked workflows stay under the same rules, so a restored one is compliant.
const WORKFLOW_DIRS = [".github/workflows", ".github/parked-workflows"];

function checkWorkflows(root, errors) {
  const dirs = WORKFLOW_DIRS.filter((dir) => existsSync(join(root, dir)));
  if (dirs.length === 0) {
    errors.push(`no workflow directory found: expected one of ${WORKFLOW_DIRS.join(", ")}`);
  }
  for (const dir of dirs) {
    checkWorkflowDir(root, dir, errors);
  }
}

function checkWorkflowDir(root, relativeDir, errors) {
  const dir = join(root, relativeDir);
  for (const name of readdirSync(dir).filter((file) => /\.ya?ml$/.test(file))) {
    const where = `${relativeDir}/${name}`;
    readFileSync(join(dir, name), "utf8")
      .split("\n")
      .forEach((text, index) => {
        const line = text.replace(/(^|\s)#.*$/, "");
        const at = `${where}:${index + 1}`;
        if (/[\w-]+-latest\b/.test(line)) {
          errors.push(`${at}: floating runner image`);
        }
        if (/\bcontinue-on-error\s*:/.test(line)) {
          errors.push(`${at}: continue-on-error makes a lane advisory`);
        }
        if (/\b(nick-fields\/retry|Wandalen\/wretry\.action|max_attempts)\b/.test(line)) {
          errors.push(`${at}: automatic retry hides flakes`);
        }
        const action = /\buses:\s*([^\s]+)/.exec(line)?.[1];
        if (action && !action.startsWith("./") && !/@[0-9a-f]{40}$/.test(action)) {
          errors.push(`${at}: ${action} is not pinned to a full commit SHA`);
        }
      });
  }
}

export function checkPins(root) {
  const errors = [];
  for (const file of find(root, "package.json")) {
    checkManifest(root, file, errors);
  }
  checkRootToolchain(root, errors);
  checkRust(root, errors);
  checkWorkflows(root, errors);
  return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = resolve(process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url)));
  const errors = checkPins(root);
  for (const error of errors) {
    console.error(`pin violation: ${error}`);
  }
  console.log(errors.length === 0 ? "pins ok" : `${errors.length} pin violation(s)`);
  process.exit(errors.length === 0 ? 0 : 1);
}
