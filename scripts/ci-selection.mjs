// Select consumers transitively, including runtime/test imports outside manifests.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// consumer -> inputs. Keep these until the corresponding imports are declared.
export const EXTRA_INPUTS = {
  "@kairos/context": ["@kairos/storage"],
  "@kairos/conformance": ["@kairos/storage", "@kairos/domain", "@kairos/context", "@kairos/kairosd", "@kairos/desktop", "@kairos/kairos-pty"],
  scripts: ["@kairos/benchmarks"],
};

// The desktop shell crate has its own Cargo workspace, so the kairos-pty Rust
// flag never covers it.
export const DESKTOP_RUST_DIR = "apps/desktop/src-tauri";

export function readWorkspaces(root) {
  const paths = ["conformance", "benchmarks", ...["apps", "services", "packages"].flatMap((group) =>
    existsSync(join(root, group)) ? readdirSync(join(root, group)).map((name) => `${group}/${name}`) : [])];
  const workspaces = paths.filter((path) => existsSync(join(root, path, "package.json"))).map((path) => {
    const manifest = JSON.parse(readFileSync(join(root, path, "package.json"), "utf8"));
    return { name: manifest.name, path, inputs: [...new Set([
      ...["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].flatMap((field) => Object.keys(manifest[field] ?? {})),
      ...(EXTRA_INPUTS[manifest.name] ?? []),
    ])] };
  });
  return [...workspaces, { name: "scripts", path: "scripts", inputs: EXTRA_INPUTS.scripts }];
}

const globalInput = (path) => ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"].includes(path) ||
  /^tsconfig(?:\.[^/]+)?\.json$/.test(path);

export function selectWorkspaces(workspaces, files) {
  const reasons = new Map();
  const select = (name, reason) => {
    if (!reasons.has(name)) reasons.set(name, new Set());
    reasons.get(name).add(reason);
  };
  for (const file of files) {
    if (globalInput(file)) {
      for (const workspace of workspaces) select(workspace.name, `shared input ${file}`);
    }
    if (file.startsWith("migrations/")) select("@kairos/storage", `migration ${file}`);
    for (const workspace of workspaces) {
      if (file.startsWith(`${workspace.path}/`)) select(workspace.name, `changed ${file}`);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const workspace of workspaces) {
      for (const input of workspace.inputs) {
        if (reasons.has(input)) {
          if (!reasons.has(workspace.name)) changed = true;
          select(workspace.name, `depends on ${input}`);
        }
      }
    }
  }
  return workspaces.filter((workspace) => reasons.has(workspace.name)).map((workspace) =>
    ({ ...workspace, reasons: [...reasons.get(workspace.name)].sort() }));
}

export function changedFiles(root, baseRef) {
  const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const base = git(["merge-base", "HEAD", baseRef]).trim();
  // diff against the working tree includes staged and unstaged edits; both sides
  // of a rename matter, so disable rename collapsing. Include new source too.
  const files = [...new Set([
    ...git(["diff", "--name-only", "--no-renames", "-z", base, "--"]).split("\0"),
    ...git(["ls-files", "--others", "--exclude-standard", "-z"]).split("\0"),
  ].filter(Boolean))].sort();
  const desktopRust = files.some((file) => file.startsWith(`${DESKTOP_RUST_DIR}/`) || file === "rust-toolchain.toml");
  return { base, files, desktopRust, rust: files.some((file) => file.startsWith("services/kairos-pty/rust/") ||
    ["Cargo.toml", "Cargo.lock", "rust-toolchain.toml"].includes(file)) };
}
